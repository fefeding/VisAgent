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
import type { AppAgent, AppIdentity, AppSession, AppStatus, AppWindow, CaptureRegion, RunningApp } from '../types';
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

function identityMatches(app: RunningApp, identity: AppIdentity): boolean {
  if (identity.bundleId && norm(app.bundleId) !== norm(identity.bundleId)) return false;
  if (identity.path) {
    const appPath = norm(app.path);
    const want = norm(identity.path);
    if (appPath !== want && !appPath.startsWith(want + '/') && !want.includes('/' + appPath.split('/').pop()!)) return false;
  }
  if (identity.name) {
    const name = norm(identity.name);
    const appName = norm(app.name);
    const bundle = norm(app.bundleId).split('.').pop() || '';
    if (appName !== name && !appName.includes(name) && !name.includes(appName) && bundle !== name) return false;
  }
  return !!(identity.bundleId || identity.path || identity.name);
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

/** macOS: System Events 按 pid 对应的应用进程取窗口 bounds（需要辅助功能权限，VisAgent 已依赖） */
async function macWindows(pid: number): Promise<AppWindow[]> {
  const apps = await macApps();
  const app = apps.find((a) => a.pid === pid);
  if (!app) return [];
  const esc = (v: string) => String(v || '').replace(/["\\]/g, '');
  const selector = app.bundleId
    ? `bundle identifier is "${esc(app.bundleId)}"`
    : `unix id is ${pid}`;
  const script = [
    'tell application "System Events"',
    `  set p to first application process whose ${selector}`,
    '  set out to ""',
    '  repeat with w in windows of p',
    '    set r to position of w',
    '    set s to size of w',
    '    set out to out & (name of w) & "|" & (item 1 of r) & "|" & (item 2 of r) & "|" & (item 1 of s) & "|" & (item 2 of s) & linefeed',
    '  end repeat',
    '  return out',
    'end tell',
  ].join('\n');
  const res = await run('osascript', ['-e', script]);
  if (!res.ok || !res.stdout.trim()) {
    // 权限不可用时的兜底：用 nut-js 窗口列表按应用名过滤（退化方案，不精确）
    const key = String(app.name || '').toLowerCase();
    return (await desktopService.listWindows())
      .filter((w) => key && (w.title || '').toLowerCase().includes(key))
      .map((w) => ({ title: w.title, left: w.left, top: w.top, width: w.width, height: w.height }));
  }
  const out: AppWindow[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const parts = line.split('|');
    if (parts.length < 5) continue;
    out.push({
      title: parts[0].trim(),
      left: Number(parts[1]) || 0, top: Number(parts[2]) || 0,
      width: Number(parts[3]) || 0, height: Number(parts[4]) || 0,
    });
  }
  return out;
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

export class AppResolver {
  private readonly sessions = new Map<string, AppSession>();
  private readonly windowCache = new Map<number, { at: number; windows: AppWindow[] }>();
  private appsCache: { at: number; apps: RunningApp[] } = { at: 0, apps: [] };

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
      .map((app) => ({ app, score: this.score(app, identity) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    // 有多个候选时，选窗口最多的那个（通常是主实例）
    for (const entry of scored) {
      const windows = await this.windowsOf(entry.app.pid);
      if (windows.length) { entry.app.windowTitles = windows.map((w) => w.title).filter(Boolean); return entry.app; }
    }
    return scored[0].app;
  }

  private score(app: RunningApp, identity: AppIdentity): number {
    let score = 0;
    if (identity.bundleId && norm(app.bundleId) === norm(identity.bundleId)) score += 100;
    if (identity.path) {
      const p = norm(app.path); const w = norm(identity.path);
      if (p === w || p.startsWith(w + '/') || w.includes('/' + p.split('/').pop())) score += 50;
    }
    if (identity.name) {
      const n = norm(identity.name); const a = norm(app.name);
      const bundle = norm(app.bundleId).split('.').pop() || '';
      if (a === n || a.includes(n) || n.includes(a) || bundle === n) score += 20;
    }
    return score;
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
      const alive = apps.find((a) => a.pid === cached.pid && this.score(a, identity) > 0);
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
          if (session) {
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
