/**
 * 应用会话解析器：Agent 所有 GUI 操作的唯一目标来源。
 *
 * 设计要点：
 * - 用 AppIdentity（bundleId / path / name）标识应用，不再用窗口标题子串去猜。
 * - 窗口按「进程 PID 归属」获取（macOS CoreGraphics / Windows EnumWindows / Linux wmctrl），
 *   所以主窗口 + 对话框都算进来，不会把重叠的其它应用框进去。
 * - ensure() 在每次 GUI 工具调用前运行：会话失效则重建；找不到且配置了 launchPath
 *   则自动启动并等待窗口出现，实现「没有启动应用时去启动它并操作」。
 * - 缓存只保留会话状态，进程重启或窗口消失会重新解析。
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AppAgent, AppIdentity, AppSession, AppStatus, AppWindow, CaptureRegion, InstalledApp, RunningApp } from '../types';
import { desktopService } from './desktop.service';

function run(command: string, args: string[], timeout = 6000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (err: any) {
      resolve({ ok: false, stdout: '', stderr: err?.message || String(err) });
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeJson<T>(text: string, fallback: T): T {
  const start = text.indexOf('{');
  const arrayStart = text.indexOf('[');
  const from = start < 0 ? arrayStart : (arrayStart < 0 ? start : Math.min(start, arrayStart));
  if (from < 0) return fallback;
  try { return JSON.parse(text.slice(from)) as T; } catch { return fallback; }
}

/** 从 Agent 当前/历史配置推导应用身份，兼容旧配置 */
export function identityOf(agent: AppAgent): AppIdentity {
  if (agent.app && (agent.app.bundleId || agent.app.name || agent.app.path)) return agent.app;
  const target = String(agent.focus?.target || '').trim();
  const match = agent.focus?.match;
  const identity: AppIdentity = {};
  if (match === 'bundle' && target) identity.bundleId = target;
  else if (target) identity.name = target;
  if (agent.launchPath) identity.path = agent.launchPath;
  if (!identity.name && !identity.bundleId && !identity.path && agent.name) identity.name = agent.name;
  return identity;
}

function norm(value: string): string {
  return String(value || '').toLowerCase().replace(/\/+$/, '').trim();
}

/**
 * 严格身份匹配：path / bundleId 是强身份，必须精确；name 只能是兜底且必须相互包含。
 * 返回匹配强度（数字越大越精确），0 表示不匹配。
 */
export function matchIdentity(app: RunningApp, identity: AppIdentity): number {
  if (identity.path) {
    const p = norm(app.path);
    const w = norm(identity.path);
    // .app 包路径必须与运行进程的可执行包路径一致（允许包内子路径）
    if (p && (p === w || p.startsWith(w + '/'))) return 100;
    // 路径已给出时不接受其它弱匹配，避免同名/同 bundle 的其它应用误命中
    return 0;
  }
  if (identity.bundleId) {
    // bundleId 必须精确相等；空 bundleId（helper 进程）不能匹配
    return norm(app.bundleId) && norm(app.bundleId) === norm(identity.bundleId) ? 80 : 0;
  }
  if (identity.name) {
    const n = norm(identity.name);
    const a = norm(app.name);
    if (!a || !n) return 0;
    if (a === n) return 60;
    // 仅在较长串包含较短串、且较短串足够具体时接受（避免「微信」命中「微信开发者工具」）
    if ((a.includes(n) || n.includes(a)) && Math.min(a.length, n.length) >= 4) return 40;
  }
  return 0;
}

function bbox(windows: AppWindow[], screen: { width: number; height: number }): CaptureRegion | null {
  const usable = windows.filter((w) => w.width >= 120 && w.height >= 100);
  if (!usable.length) return null;
  const left = Math.max(0, Math.min(...usable.map((w) => w.left)));
  const top = Math.max(0, Math.min(...usable.map((w) => w.top)));
  const right = Math.min(screen.width || 4096, Math.max(...usable.map((w) => w.left + w.width)));
  const bottom = Math.min(screen.height || 4096, Math.max(...usable.map((w) => w.top + w.height)));
  if (right <= left || bottom <= top) return null;
  return {
    left, top, width: right - left, height: bottom - top,
    windows: usable.map((w) => w.title).filter(Boolean),
  };
}

/** macOS: NSWorkspace 拿 pid/bundleId/path；CoreGraphics 按 pid 拿窗口 */
async function macApps(): Promise<RunningApp[]> {
  const script = [
    'ObjC.import("AppKit");',
    'var ws = $.NSWorkspace.sharedWorkspace;',
    'var apps = ws.runningApplications;',
    'var out = [];',
    'for (var i = 0; i < apps.count; i++) {',
    '  var a = apps.objectAtIndex(i);',
    '  var name = ObjC.unwrap(a.localizedName) || "";',
    '  var bid = ObjC.unwrap(a.bundleIdentifier) || "";',
    '  var url = a.bundleURL || a.executableURL;',
    '  var path = url ? (ObjC.unwrap(url.path) || "") : "";',
    '  if (name) out.push({ pid: Number(a.processIdentifier), name: name, bundleId: bid, path: path, windowTitles: [] });',
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const res = await run('osascript', ['-l', 'JavaScript', '-e', script]);
  return safeJson<RunningApp[]>(res.stdout || res.stderr, []);
}

/**
 * macOS: CoreGraphics 按 PID 取窗口（只需屏幕录制权限，截图本来就需要）。
 * 不依赖 System Events 的辅助功能权限，窗口标题是小程序名也能正确归属。
 */
async function macWindows(pid: number): Promise<AppWindow[]> {
  const script = [
    'ObjC.import("CoreGraphics");',
    'var list = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID);',
    'var n = $.CFArrayGetCount(list);',
    'var out = [];',
    'for (var i = 0; i < n; i++) {',
    '  var d = ObjC.castRefToObject($.CFArrayGetValueAtIndex(list, i));',
    '  var owner = Number(ObjC.unwrap(d.objectForKey("kCGWindowOwnerPID"))) || 0;',
    '  if (owner !== ' + pid + ') continue;',
    '  var layer = Number(ObjC.unwrap(d.objectForKey("kCGWindowLayer"))) || 0;',
    '  if (layer !== 0) continue;',
    '  var b = d.objectForKey("kCGWindowBounds");',
    '  var title = String(ObjC.unwrap(d.objectForKey("kCGWindowName")) || "");',
    '  out.push({ title: title,',
    '    left: Number(ObjC.unwrap(b.objectForKey("X"))) || 0,',
    '    top: Number(ObjC.unwrap(b.objectForKey("Y"))) || 0,',
    '    width: Number(ObjC.unwrap(b.objectForKey("Width"))) || 0,',
    '    height: Number(ObjC.unwrap(b.objectForKey("Height"))) || 0 });',
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const res = await run('osascript', ['-l', 'JavaScript', '-e', script]);
  const rows = safeJson<AppWindow[]>(res.stdout || res.stderr, []);
  return Array.isArray(rows) ? rows.filter((w) => w.width >= 120 && w.height >= 100) : [];
}

/** Windows: Get-Process 列应用；EnumWindows + GetWindowRect 取该 pid 的窗口 */
async function winApps(): Promise<RunningApp[]> {
  const res = await run('powershell', ['-NoProfile', '-Command',
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object Id,ProcessName,Path,MainWindowTitle | ConvertTo-Json -Compress"]);
  const rows = safeJson<any>(res.stdout, []);
  const list = Array.isArray(rows) ? rows : [rows];
  return list.filter((r: any) => r && r.Id).map((r: any) => ({
    pid: Number(r.Id), name: String(r.ProcessName || ''), path: r.Path ? String(r.Path) : undefined,
    windowTitles: r.MainWindowTitle ? [String(r.MainWindowTitle)] : [],
  }));
}

async function winWindows(pid: number): Promise<AppWindow[]> {
  const script = [
    'Add-Type @"',
    'using System; using System.Text; using System.Runtime.InteropServices;',
    'public class VAWin {',
    '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
    '  public struct RECT { public int Left, Top, Right, Bottom; }',
    '}',
    '"@',
    '$out = @()',
    '$cb = [VAWin+EnumProc]{ param($h,$l)',
    '  if (-not [VAWin]::IsWindowVisible($h)) { return $true }',
    '  $wp = [uint32]0; [void][VAWin]::GetWindowThreadProcessId($h, [ref]$wp)',
    '  if ($wp -ne ' + pid + ') { return $true }',
    '  $sb = New-Object System.Text.StringBuilder 512; [void][VAWin]::GetWindowText($h,$sb,512)',
    '  $r = New-Object VAWin+RECT; [void][VAWin]::GetWindowRect($h,[ref]$r)',
    '  $out += [pscustomobject]@{ title=$sb.ToString(); left=$r.Left; top=$r.Top; width=($r.Right-$r.Left); height=($r.Bottom-$r.Top) }',
    '  return $true',
    '}',
    '[void][VAWin]::EnumWindows($cb,[IntPtr]::Zero)',
    '$out | ConvertTo-Json -Compress',
  ].join('\n');
  const res = await run('powershell', ['-NoProfile', '-Command', script], 10000);
  const rows = safeJson<any>(res.stdout, []);
  const list = Array.isArray(rows) ? rows : [rows];
  return list.filter((r: any) => r && r.width).map((r: any) => ({
    title: String(r.title || ''), left: Number(r.left) || 0, top: Number(r.top) || 0,
    width: Number(r.width) || 0, height: Number(r.height) || 0,
  }));
}

/** Linux: wmctrl -lpG 的窗口列表带 pid；ps 补应用名 */
async function linuxApps(): Promise<RunningApp[]> {
  const res = await run('wmctrl', ['-lpG']);
  const apps: RunningApp[] = [];
  for (const line of res.stdout.split('\n')) {
    const m = line.trim().match(/^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(.+)$/i);
    if (!m) continue;
    const pid = Number(m[3]);
    const title = m[8].trim();
    const existing = apps.find((a) => a.pid === pid);
    if (existing) { if (title) existing.windowTitles.push(title); continue; }
    apps.push({ pid, name: title.split(/[\s—-]/)[0] || String(pid), windowTitles: title ? [title] : [] });
  }
  return apps;
}

async function linuxWindows(pid: number): Promise<AppWindow[]> {
  const res = await run('wmctrl', ['-lpG']);
  const out: AppWindow[] = [];
  for (const line of res.stdout.split('\n')) {
    const m = line.trim().match(/^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(.+)$/i);
    if (!m || Number(m[3]) !== pid) continue;
    out.push({
      title: m[8].trim(), left: Number(m[4]) || 0, top: Number(m[5]) || 0,
      width: Number(m[6]) || 0, height: Number(m[7]) || 0,
    });
  }
  return out;
}

/** 用 NSBundle 批量读取本地化显示名 + bundle id（一次 osascript，避免逐个 plutil） */
async function macAppMetadata(paths: string[]): Promise<Array<{ name: string; bundleId: string }>> {
  if (!paths.length) return [];
  const script = [
    'ObjC.import("Foundation");',
    'var paths = ' + JSON.stringify(paths) + ';',
    'var out = [];',
    'for (var i = 0; i < paths.length; i++) {',
    '  var b = $.NSBundle.bundleWithPath(paths[i]);',
    '  var n = "", id = "";',
    '  try {',
    '    n = ObjC.unwrap(b.objectForInfoDictionaryKey("CFBundleDisplayName")) || ObjC.unwrap(b.objectForInfoDictionaryKey("CFBundleName")) || "";',
    '    id = ObjC.unwrap(b.objectForInfoDictionaryKey("CFBundleIdentifier")) || "";',
    '  } catch (e) {}',
    '  out.push({ name: String(n), bundleId: String(id) });',
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const res = await run('osascript', ['-l', 'JavaScript', '-e', script], 15000);
  const rows = safeJson<Array<{ name: string; bundleId: string }>>(res.stdout || res.stderr, []);
  return Array.isArray(rows) ? rows : [];
}

/** 读取 .app 在各语言 .lproj 下的显示名（窗口标题可能用英文别名） */
async function macAppAllNames(appPath: string): Promise<string[]> {
  const names = new Set<string>();
  const info = path.join(appPath, 'Contents', 'Info.plist');
  for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
    const res = await run('plutil', ['-extract', key, 'raw', '-o', '-', info], 2000);
    if (res.ok && res.stdout.trim()) names.add(res.stdout.trim());
  }
  const resDir = path.join(appPath, 'Contents', 'Resources');
  try {
    const entries = await fs.promises.readdir(resDir);
    for (const entry of entries.filter((e) => /\.lproj$/i.test(e)).slice(0, 12)) {
      const strings = path.join(resDir, entry, 'InfoPlist.strings');
      if (!fs.existsSync(strings)) continue;
      const res = await run('plutil', ['-extract', 'CFBundleDisplayName', 'raw', '-o', '-', strings], 2000);
      if (res.ok && res.stdout.trim()) names.add(res.stdout.trim());
    }
  } catch { /* ignore */ }
  return [...names];
}

/** macOS: 扫描常见 Applications 目录，使用本地化应用名 */
async function macInstalledApps(): Promise<InstalledApp[]> {
  const roots = ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')];
  const seen = new Set<string>();
  const apps: InstalledApp[] = [];
  for (const root of roots) {
    let entries: string[] = [];
    try { entries = await fs.promises.readdir(root); } catch { continue; }
    for (const entry of entries) {
      if (!/\.app$/i.test(entry)) continue;
      const appPath = path.join(root, entry);
      const key = appPath.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      apps.push({ name: entry.replace(/\.app$/i, ''), path: appPath });
    }
  }
  const meta = await macAppMetadata(apps.map((a) => a.path));
  apps.forEach((a, i) => {
    if (meta[i]?.name) a.name = meta[i].name;
    if (meta[i]?.bundleId) a.bundleId = meta[i].bundleId;
  });
  return apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/** Windows: 注册表卸载项 */
async function winInstalledApps(): Promise<InstalledApp[]> {
  const keys = [
    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  ].map((k) => `'${k}'`).join(',');
  const script = [
    `$keys = @(${keys})`,
    '$items = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -and ($_.DisplayIcon -or $_.InstallLocation) }',
    '$items | Select-Object DisplayName,DisplayIcon,InstallLocation | ConvertTo-Json -Compress',
  ].join('; ');
  const res = await run('powershell', ['-NoProfile', '-Command', script], 10000);
  const rows = safeJson<any>(res.stdout, []);
  const list = Array.isArray(rows) ? rows : [rows];
  const seen = new Set<string>();
  const apps: InstalledApp[] = [];
  for (const r of list) {
    if (!r?.DisplayName) continue;
    const icon = String(r.DisplayIcon || '').split(',')[0].replace(/^"|"$/g, '').trim();
    const install = String(r.InstallLocation || '').replace(/^"|"$/g, '').trim();
    const exe = icon && /\.(exe|bat|cmd)$/i.test(icon) ? icon : '';
    const target = exe || install;
    if (!target) continue;
    const key = target.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    apps.push({ name: String(r.DisplayName), path: target });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/** Linux: freedesktop .desktop 文件 */
async function linuxInstalledApps(): Promise<InstalledApp[]> {
  const dirs = ['/usr/share/applications', path.join(os.homedir(), '.local/share/applications')];
  const seen = new Set<string>();
  const apps: InstalledApp[] = [];
  for (const dir of dirs) {
    let entries: string[] = [];
    try { entries = await fs.promises.readdir(dir); } catch { continue; }
    for (const entry of entries) {
      if (!entry.endsWith('.desktop')) continue;
      let text = '';
      try { text = await fs.promises.readFile(path.join(dir, entry), 'utf8'); } catch { continue; }
      const field = (key: string) => text.split(/\r?\n/).find((l) => l.startsWith(key + '='))?.slice(key.length + 1).trim() || '';
      const name = field('Name');
      const execLine = field('Exec');
      if (!name || !execLine) continue;
      const exe = execLine.split(/\s+/)[0].replace(/^["']|["']$/g, '');
      if (!exe || seen.has(exe.toLowerCase())) continue;
      seen.add(exe.toLowerCase());
      apps.push({ name, path: exe });
    }
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export class AppResolver {
  private readonly sessions = new Map<string, AppSession>();
  private readonly windowCache = new Map<number, { at: number; windows: AppWindow[] }>();
  private appsCache: { at: number; apps: RunningApp[] } = { at: 0, apps: [] };

  /** 已安装应用列表（Agent 配置用） */
  async listInstalledApps(): Promise<InstalledApp[]> {
    return process.platform === 'darwin' ? macInstalledApps()
      : process.platform === 'win32' ? winInstalledApps() : linuxInstalledApps();
  }

  /** 从用户选中的可执行文件路径推导身份 */
  async identityFromPath(target: string): Promise<InstalledApp> {
    const clean = String(target || '').trim();
    const name = path.basename(clean).replace(/\.(app|exe|bat|cmd|desktop)$/i, '') || clean;
    let localName = name;
    let bundleId = '';
    if (process.platform === 'darwin' && /\.app$/i.test(clean)) {
      const meta = await macAppMetadata([clean]);
      if (meta[0]?.name) localName = meta[0].name;
      bundleId = meta[0]?.bundleId || '';
    }
    return { name: localName, bundleId: bundleId || undefined, path: clean };
  }

  async listApps(): Promise<RunningApp[]> {
    const now = Date.now();
    if (now - this.appsCache.at < 1000 && this.appsCache.apps.length) return this.appsCache.apps;
    const apps = process.platform === 'darwin' ? await macApps()
      : process.platform === 'win32' ? await winApps() : await linuxApps();
    this.appsCache = { at: now, apps };
    return apps;
  }

  async windowsOf(pid: number): Promise<AppWindow[]> {
    const cached = this.windowCache.get(pid);
    if (cached && Date.now() - cached.at < 800) return cached.windows;
    const windows = process.platform === 'darwin' ? await macWindows(pid)
      : process.platform === 'win32' ? await winWindows(pid) : await linuxWindows(pid);
    this.windowCache.set(pid, { at: Date.now(), windows });
    return windows;
  }

  private async findApp(identity: AppIdentity): Promise<RunningApp | null> {
    const apps = await this.listApps();
    const scored = apps
      .map((app) => ({ app, score: matchIdentity(app, identity) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    // 只接受最高匹配强度的候选；同强度时优先有窗口的实例
    const best = scored[0].score;
    const top = scored.filter((entry) => entry.score === best);
    for (const entry of top) {
      const windows = await this.windowsOf(entry.app.pid);
      if (windows.length) {
        entry.app.windowTitles = windows.map((w) => w.title).filter(Boolean);
        return entry.app;
      }
    }
    return top[0].app;
  }

  private async buildSession(agent: AppAgent, app: RunningApp, launchedByUs: boolean): Promise<AppSession> {
    const windows = await this.windowsOf(app.pid);
    const screen = desktopService.size;
    return {
      agentId: agent.id,
      identity: identityOf(agent),
      pid: app.pid, name: app.name, bundleId: app.bundleId, path: app.path,
      windows, region: bbox(windows, screen), launchedByUs, since: Date.now(),
    };
  }

  /** 解析当前 Agent 的目标应用；不启动 */
  async resolve(agent: AppAgent): Promise<AppSession | null> {
    const identity = identityOf(agent);
    const app = await this.findApp(identity);
    if (!app) return null;
    return this.buildSession(agent, app, this.sessions.get(agent.id)?.pid === app.pid && this.sessions.get(agent.id)!.launchedByUs);
  }

  /** GUI 操作前调用：复用有效会话，失效则重建；需要时自动启动应用 */
  async ensure(agent: AppAgent, options: { autoLaunch?: boolean } = {}): Promise<AppSession | null> {
    const identity = identityOf(agent);
    const cached = this.sessions.get(agent.id);
    if (cached) {
      const apps = await this.listApps();
      const alive = apps.find((a) => a.pid === cached.pid && matchIdentity(a, identity) > 0);
      if (alive) {
        const windows = await this.windowsOf(alive.pid);
        cached.windows = windows;
        cached.region = bbox(windows, desktopService.size);
        cached.identity = identity;
        return cached;
      }
      this.sessions.delete(agent.id);
    }

    const resolved = await this.resolve(agent);
    if (resolved) { this.sessions.set(agent.id, resolved); return resolved; }

    if (options.autoLaunch !== false && agent.launchPath) {
      const launched = await desktopService.launchApp(agent.launchPath);
      if (launched.ok) {
        for (let i = 0; i < 18; i++) {
          await sleep(400);
          const session = await this.resolve(agent);
          // 必须等到窗口真正出现再建会话，否则预览会先截一张全屏图
          if (session && session.windows.length) {
            session.launchedByUs = true;
            session.since = Date.now();
            this.sessions.set(agent.id, session);
            return session;
          }
        }
      }
    }
    return null;
  }

  getSession(agentId: string): AppSession | null {
    return this.sessions.get(agentId) || null;
  }

  async status(agent: AppAgent): Promise<AppStatus> {
    const session = await this.ensure(agent, { autoLaunch: false });
    if (session) this.sessions.set(agent.id, session);
    const current = this.sessions.get(agent.id) || session;
    return {
      session: current,
      running: !!current,
      message: current
        ? `指向 ${current.name}${current.pid ? `（PID ${current.pid}）` : ''} · ${current.windows.length ? `${current.windows.length} 个窗口` : '无可见窗口，将使用全屏'}`
        : (agent.launchPath ? '应用未启动，点击「启动」后自动指向' : '未找到目标应用，请先打开它或配置启动路径'),
    };
  }

  /** 只停止由本 Agent 启动的实例 */
  async stop(agent: AppAgent): Promise<{ ok: boolean; detail: string }> {
    const session = this.sessions.get(agent.id);
    if (!session) return { ok: false, detail: '当前 Agent 没有正在指向的应用实例' };
    if (!session.launchedByUs) return { ok: false, detail: '该应用不是由本 Agent 启动的，只能解除指向，不能停止' };
    const result = await desktopService.stopProcess(session.pid, session.name);
    if (result.ok) this.sessions.delete(agent.id);
    return result;
  }

  async restart(agent: AppAgent): Promise<{ ok: boolean; detail: string }> {
    const session = this.sessions.get(agent.id);
    if (session?.launchedByUs) {
      const stopped = await this.stop(agent);
      if (!stopped.ok) return stopped;
    }
    const next = await this.ensure(agent, { autoLaunch: true });
    return next
      ? { ok: true, detail: `已重启并指向 ${next.name}（PID ${next.pid}）` }
      : { ok: false, detail: '已请求启动，但未识别到应用进程' };
  }

  release(agentId: string): void {
    this.sessions.delete(agentId);
  }
}

export const appResolver = new AppResolver();
