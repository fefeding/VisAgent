/**
 * 本机桌面服务：屏幕采集 + 系统级键鼠注入 + 应用聚焦。
 *
 * 从 fshell 的 local-desktop.service.ts 移植并简化：
 * - 只查询 macOS 权限状态，绝不调用 askFor*Access 主动弹窗；
 * - 以普通用户运行，root 下明确报错；
 * - 采用逻辑分辨率（Retina 降采样），与 UI 输入坐标一致。
 */
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import { createRequire } from 'module';
import { execFile } from 'child_process';
import type { AppAgent } from '../types';

/** 窗口标题/进程名只允许安全字符，避免 AppleScript / PowerShell 注入 */
function sanitizeTarget(value: string): string {
  return String(value || '').replace(/["'`$<>;\\|&]/g, '').trim().slice(0, 120);
}

function isSafeToken(value: string): boolean {
  return /^[A-Za-z0-9._\-\u4e00-\u9fa5 ]+$/.test(value);
}

export function sanitizeFocusTarget(value: string): string {
  const clean = sanitizeTarget(value);
  return isSafeToken(clean) ? clean : '';
}

export type DesktopButton = 'left' | 'middle' | 'right';

export type DesktopInput =
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseMoveRelative'; dx: number; dy: number }
  | { type: 'mouseDown' | 'mouseUp'; button: DesktopButton }
  | { type: 'click'; x: number; y: number; button?: DesktopButton; doubleClick?: boolean }
  | { type: 'scroll'; deltaX?: number; deltaY?: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string; modifiers?: string[] }
  | { type: 'keyDown' | 'keyUp'; code: string };

export interface DesktopFrame {
  data: string; // base64 PNG，无 data: 前缀
  width: number;
  height: number;
  at: number;
  /** 原始抓屏 hash，用于截图去重 */
  signature: string;
  /** 区域截图在桌面逻辑坐标系中的左上角（全屏截图时为 0,0） */
  originX: number;
  originY: number;
  /** 图片像素 / 桌面逻辑像素；点击坐标换算：桌面坐标 = origin + 图片坐标 / scale */
  scale: number;
  /** 截图范围描述，供 AI 理解坐标换算 */
  scope: 'screen' | 'app';
  /** 参与包围盒的窗口标题 */
  windows?: string[];
}

export interface DesktopWindow {
  id: string;
  title: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CaptureRegion {
  left: number;
  top: number;
  width: number;
  height: number;
  windows: string[];
}

export interface DesktopCapabilities {
  available: boolean;
  platform: string;
  arch: string;
  reason?: string;
  width: number;
  height: number;
  physicalWidth?: number;
  physicalHeight?: number;
  /** macOS 权限明细，供 UI 指引 */
  permissions?: { screen: string; accessibility: string };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(width: number, height: number, channels: number, data: Buffer): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const CODE_TO_KEY: Record<string, string> = {
  Escape: 'Escape', F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
  Backquote: 'Grave', Minus: 'Minus', Equal: 'Equal', Backspace: 'Backspace',
  Tab: 'Tab', BracketLeft: 'LeftBracket', BracketRight: 'RightBracket', Backslash: 'Backslash',
  Semicolon: 'Semicolon', Quote: 'Quote', Enter: 'Return', NumpadEnter: 'Enter',
  Comma: 'Comma', Period: 'Period', Slash: 'Slash', Space: 'Space',
  Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  ControlLeft: 'LeftControl', ControlRight: 'RightControl',
  ShiftLeft: 'LeftShift', ShiftRight: 'RightShift',
  AltLeft: 'LeftAlt', AltRight: 'RightAlt',
  MetaLeft: 'LeftCmd', MetaRight: 'RightCmd',
  CapsLock: 'CapsLock', NumLock: 'NumLock', ScrollLock: 'ScrollLock',
  IntlBackslash: 'Backslash', ContextMenu: 'Menu',
  NumpadAdd: 'Add', NumpadSubtract: 'Subtract', NumpadMultiply: 'Multiply',
  NumpadDivide: 'Divide', NumpadDecimal: 'Decimal', NumpadEqual: 'NumPadEqual',
  AudioVolumeMute: 'AudioMute', AudioVolumeDown: 'AudioVolDown', AudioVolumeUp: 'AudioVolUp',
  MediaPlayPause: 'AudioPlay', MediaStop: 'AudioStop', MediaTrackNext: 'AudioNext', MediaTrackPrevious: 'AudioPrev',
};
for (let i = 0; i <= 9; i++) CODE_TO_KEY[`Digit${i}`] = `Num${i}`;
for (let i = 0; i <= 9; i++) CODE_TO_KEY[`Numpad${i}`] = `NumPad${i}`;
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') CODE_TO_KEY[`Key${ch}`] = ch;

function runCommand(command: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 全局 GUI 串行锁：所有 Agent 共用一块屏幕，截图/键鼠/聚焦必须互斥 */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

export class DesktopService {
  private nut: any;
  private initError = '';
  private screenWidth = 0;
  private screenHeight = 0;
  private lastSignature = '';
  private permissionStatus: { screen: string; accessibility: string } | null = null;
  private permissionCheckedAt = 0;
  private readonly mutex = new Mutex();

  private macPermissions(): { screen: string; accessibility: string } | null {
    if (process.platform !== 'darwin') return null;
    const now = Date.now();
    if (this.permissionStatus && now - this.permissionCheckedAt < 1000) return this.permissionStatus;
    try {
      const requireFromNut = createRequire(require.resolve('@nut-tree-fork/nut-js'));
      const permissions = requireFromNut('@nut-tree-fork/node-mac-permissions');
      this.permissionStatus = {
        screen: String(permissions.getAuthStatus('screen') || 'not determined'),
        accessibility: String(permissions.getAuthStatus('accessibility') || 'not determined'),
      };
    } catch {
      this.permissionStatus = null;
    }
    this.permissionCheckedAt = now;
    return this.permissionStatus;
  }

  private isRootProcess(): boolean {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }

  private permissionFailureReason(): string | null {
    if (process.platform === 'darwin' && this.isRootProcess()) {
      return '检测到以 sudo/root 启动；macOS 屏幕录制在 root 下无法稳定生效，请用普通用户运行 npm run dev。';
    }
    const p = this.macPermissions();
    if (!p) return null;
    const missing: string[] = [];
    if (p.screen !== 'authorized') missing.push('屏幕录制');
    if (p.accessibility !== 'authorized') missing.push('辅助功能');
    if (!missing.length) return null;
    return `请先在「系统设置 → 隐私与安全性」中授予「${missing.join('」和「')}」权限给运行本服务的终端 / Node，然后重开桌面。`;
  }

  async openPermissionSettings(): Promise<{ screen: string; accessibility: string; reason: string | null }> {
    this.permissionStatus = null;
    this.permissionCheckedAt = 0;
    const p = this.macPermissions();
    const reason = this.permissionFailureReason();
    if (process.platform === 'darwin' && !this.isRootProcess()) {
      const pane = p?.screen !== 'authorized'
        ? 'Privacy_ScreenCapture'
        : p?.accessibility !== 'authorized'
          ? 'Privacy_Accessibility'
          : null;
      if (pane) {
        try { execFile('open', [`x-apple.systempreferences:com.apple.preference.security?${pane}`], () => {}); } catch { /* ignore */ }
      }
    }
    return { screen: p?.screen || 'unknown', accessibility: p?.accessibility || 'unknown', reason };
  }

  private ensure(): boolean {
    if (this.nut) return true;
    if (this.initError) return false;
    try {
      this.nut = require('@nut-tree-fork/nut-js');
      return true;
    } catch (err: any) {
      this.initError = err?.message || String(err);
      return false;
    }
  }

  async capabilities(): Promise<DesktopCapabilities> {
    const base = { platform: process.platform, arch: process.arch };
    if (!this.ensure()) {
      return { ...base, available: false, width: 0, height: 0, reason: `桌面自动化模块不可用：${this.initError}` };
    }
    const reason = this.permissionFailureReason();
    if (reason) {
      return { ...base, available: false, width: 0, height: 0, reason, permissions: this.macPermissions() || undefined };
    }
    try {
      const image = await this.nut.screen.grab();
      const densityX = image.pixelDensity?.scaleX || 1;
      const densityY = image.pixelDensity?.scaleY || 1;
      const physicalWidth = image.width;
      const physicalHeight = image.height;
      this.screenWidth = Math.max(1, Math.round(physicalWidth / densityX));
      this.screenHeight = Math.max(1, Math.round(physicalHeight / densityY));
      return {
        ...base, available: true,
        width: this.screenWidth, height: this.screenHeight,
        physicalWidth, physicalHeight,
        permissions: this.macPermissions() || undefined,
      };
    } catch (err: any) {
      return { ...base, available: false, width: 0, height: 0, reason: err?.message || String(err) };
    }
  }

  /** 列出当前可见窗口（标题 + 逻辑坐标区域），供按应用裁剪截图使用 */
  async listWindows(): Promise<DesktopWindow[]> {
    if (!this.ensure()) return [];
    try {
      const windows = await this.nut.getWindows();
      const result: DesktopWindow[] = [];
      for (let i = 0; i < windows.length; i++) {
        const window = windows[i];
        try {
          const [title, region] = await Promise.all([window.getTitle(), window.getRegion()]);
          const width = Math.round(Number(region?.width) || 0);
          const height = Math.round(Number(region?.height) || 0);
          // 过滤菜单栏小图标、Dock 等系统窗口
          if (width < 120 || height < 100) continue;
          if (/^(Dock|NotificationCenter|ControlCenter|QQPCWatermark)$/i.test(String(title || ''))) continue;
          result.push({
            id: String(i),
            title: String(title || ''),
            left: Math.round(Number(region?.left) || 0),
            top: Math.round(Number(region?.top) || 0),
            width, height,
          });
        } catch { /* 单个窗口读取失败不影响其它窗口 */ }
      }
      return result;
    } catch {
      return [];
    }
  }

  /**
   * 计算应用截图范围：主窗口 + 与之重叠/包含的子窗口（对话框、弹出层）的最小包围盒。
   * 匹配规则：focus.target 命中标题；或使用 agent.captureWindowTitles 自定义标题关键词。
   */
  async appRegion(agent: AppAgent | undefined): Promise<CaptureRegion | null> {
    const windows = await this.listWindows();
    if (!windows.length) return null;
    const keywords = (agent as any)?.captureWindowTitles as string[] | undefined;
    const explicit = Array.isArray(keywords) && keywords.length > 0;
    const target = sanitizeFocusTarget(agent?.focus?.target || '');
    const patterns = (explicit ? keywords : target ? [target] : [])
      .map((k) => sanitizeFocusTarget(k).toLowerCase())
      .filter(Boolean);
    if (!patterns.length) return null;

    const matches = windows.filter((w) => {
      const title = (w.title || '').toLowerCase();
      return patterns.some((p) => title.includes(p));
    });
    if (!matches.length) return null;

    // 显式配置标题时，只取这些窗口（用户已明确指定主窗口与子界面），避免把重叠的其它应用窗口框进来。
    if (explicit) {
      const left = Math.max(0, Math.min(...matches.map((w) => w.left)));
      const top = Math.max(0, Math.min(...matches.map((w) => w.top)));
      const right = Math.min(this.screenWidth || 4096, Math.max(...matches.map((w) => w.left + w.width)));
      const bottom = Math.min(this.screenHeight || 4096, Math.max(...matches.map((w) => w.top + w.height)));
      if (right <= left || bottom <= top) return null;
      return {
        left, top, width: right - left, height: bottom - top,
        windows: matches.map((w) => w.title).filter(Boolean),
      };
    }

    // 未显式配置时：把中心落在主窗口外扩 120px、尺寸不超过主窗口 1.6 倍的窗口视为子界面。
    const primary = matches[0];
    const expanded = {
      left: primary.left - 120, top: primary.top - 120,
      right: primary.left + primary.width + 120, bottom: primary.top + primary.height + 120,
    };
    const included = windows.filter((w) => {
      if (matches.some((m) => m.id === w.id)) return true;
      const cx = w.left + w.width / 2;
      const cy = w.top + w.height / 2;
      return cx >= expanded.left && cx <= expanded.right && cy >= expanded.top && cy <= expanded.bottom
        && w.width <= primary.width * 1.6 && w.height <= primary.height * 1.6;
    });

    const left = Math.max(0, Math.min(...included.map((w) => w.left)));
    const top = Math.max(0, Math.min(...included.map((w) => w.top)));
    const right = Math.min(this.screenWidth || 4096, Math.max(...included.map((w) => w.left + w.width)));
    const bottom = Math.min(this.screenHeight || 4096, Math.max(...included.map((w) => w.top + w.height)));
    if (right <= left || bottom <= top) return null;
    return {
      left, top, width: right - left, height: bottom - top,
      windows: included.map((w) => w.title).filter(Boolean),
    };
  }

  /** 主动拒绝抓屏时的授权弹窗风险：未授权返回 null，不调用 grab。支持按应用窗口区域裁剪。 */
  async captureFrame(maxEdge = 0, agent?: AppAgent, useAppRegion = true): Promise<DesktopFrame | null> {
    return this.mutex.run(async () => {
      if (!this.ensure() || this.permissionFailureReason()) return null;
      try {
        const region = useAppRegion ? await this.appRegion(agent) : null;
        const grabbed = await this.nut.screen.grab();
        const image = grabbed.colorMode === 0 ? await grabbed.toRGB() : grabbed;
        const channels = image.channels || 3;
        const density = image.pixelDensity?.scaleX || 1;
        let scale = density > 1 ? 1 / density : 1;
        let width = Math.max(1, Math.round(image.width * scale));
        let height = Math.max(1, Math.round(image.height * scale));
        const edge = Math.max(width, height);
        if (maxEdge > 0 && edge > maxEdge) scale *= maxEdge / edge;
        width = Math.max(1, Math.round(image.width * scale));
        height = Math.max(1, Math.round(image.height * scale));
        this.screenWidth = Math.max(this.screenWidth, Math.round(image.width * (density > 1 ? 1 / density : 1)));
        this.screenHeight = Math.max(this.screenHeight, Math.round(image.height * (density > 1 ? 1 / density : 1)));

        let data = image.data as Buffer;
        if (width !== image.width || height !== image.height) {
          const out = Buffer.alloc(width * height * channels);
          for (let y = 0; y < height; y++) {
            const srcY = Math.min(image.height - 1, Math.floor(y / scale));
            for (let x = 0; x < width; x++) {
              const srcX = Math.min(image.width - 1, Math.floor(x / scale));
              const src = (srcY * image.width + srcX) * channels;
              const dst = (y * width + x) * channels;
              data.copy(out, dst, src, src + channels);
            }
          }
          data = out;
        }

        // 图片像素 / 桌面逻辑像素（Retina 降采样 + maxEdge 缩放后的总比例）
        const imageScale = width / Math.max(1, this.screenWidth);
        let originX = 0;
        let originY = 0;
        let scope: 'screen' | 'app' = 'screen';
        let windows: string[] | undefined;
        if (region && width > 0 && height > 0) {
          const cropLeft = Math.max(0, Math.min(width - 1, Math.round(region.left * imageScale)));
          const cropTop = Math.max(0, Math.min(height - 1, Math.round(region.top * imageScale)));
          const cropWidth = Math.max(1, Math.min(width - cropLeft, Math.round(region.width * imageScale)));
          const cropHeight = Math.max(1, Math.min(height - cropTop, Math.round(region.height * imageScale)));
          const cropped = Buffer.alloc(cropWidth * cropHeight * channels);
          for (let y = 0; y < cropHeight; y++) {
            const src = ((cropTop + y) * width + cropLeft) * channels;
            cropped.set(data.subarray(src, src + cropWidth * channels), y * cropWidth * channels);
          }
          data = cropped;
          width = cropWidth;
          height = cropHeight;
          // origin 使用桌面逻辑坐标；图片坐标 / imageScale + origin = 桌面逻辑坐标
          originX = region.left;
          originY = region.top;
          scope = 'app';
          windows = region.windows;
        }

        const png = encodePng(width, height, channels, data);
        const signature = crypto.createHash('sha1').update(data).digest('hex');
        this.lastSignature = signature;
        return { data: png.toString('base64'), width, height, at: Date.now(), signature, originX, originY, scale: imageScale, scope, windows };
      } catch {
        return null;
      }
    });
  }

  get signature(): string {
    return this.lastSignature;
  }

  get size(): { width: number; height: number } {
    return { width: this.screenWidth, height: this.screenHeight };
  }

  async applyInput(input: DesktopInput): Promise<void> {
    return this.mutex.run(async () => {
      await this.applyInputLocked(input);
    });
  }

  private async applyInputLocked(input: DesktopInput): Promise<void> {
    if (!this.ensure()) throw new Error(this.initError || '桌面自动化模块不可用');
    const reason = this.permissionFailureReason();
    if (reason) throw new Error(reason);
    const { mouse, keyboard, Key, Button } = this.nut;
    const button = (name: DesktopButton = 'left') =>
      name === 'right' ? Button.RIGHT : name === 'middle' ? Button.MIDDLE : Button.LEFT;

    switch (input.type) {
      case 'mouseMove':
        await mouse.setPosition({ x: Math.round(input.x), y: Math.round(input.y) });
        break;
      case 'mouseMoveRelative': {
        const pos = await mouse.getPosition();
        const clamp = (v: number, max: number) => Math.max(0, Math.min(max > 0 ? max - 1 : Number.MAX_SAFE_INTEGER, v));
        await mouse.setPosition({
          x: clamp(Math.round(pos.x + (Number(input.dx) || 0)), this.screenWidth),
          y: clamp(Math.round(pos.y + (Number(input.dy) || 0)), this.screenHeight),
        });
        break;
      }
      case 'mouseDown':
        await mouse.pressButton(button(input.button));
        break;
      case 'mouseUp':
        await mouse.releaseButton(button(input.button));
        break;
      case 'click':
        await mouse.setPosition({ x: Math.round(input.x), y: Math.round(input.y) });
        if (input.doubleClick) await mouse.doubleClick(button(input.button));
        else await mouse.click(button(input.button));
        break;
      case 'scroll': {
        const dy = Number(input.deltaY) || 0;
        const dx = Number(input.deltaX) || 0;
        const amount = Math.max(1, Math.min(20, Math.round(Math.abs(dy || dx) / 100) || 1));
        if (dy > 0) await mouse.scrollDown(amount);
        else if (dy < 0) await mouse.scrollUp(amount);
        else if (dx > 0) await mouse.scrollRight(amount);
        else await mouse.scrollLeft(amount);
        break;
      }
      case 'type':
        await keyboard.type(String(input.text || ''));
        break;
      case 'key': {
        const metaKey = process.platform === 'darwin' ? Key.LeftCmd : (process.platform === 'win32' ? Key.LeftWin : Key.LeftMeta);
        const modKeys = (input.modifiers || []).map((m) => String(m).toLowerCase()).map((m) => {
          if (m === 'ctrl' || m === 'control') return Key.LeftControl;
          if (m === 'shift') return Key.LeftShift;
          if (m === 'alt') return Key.LeftAlt;
          if (m === 'meta' || m === 'cmd' || m === 'win') return metaKey;
          return undefined;
        }).filter((k) => k !== undefined) as number[];
        let key = this.toKey(input.key);
        if (key === undefined && String(input.key).length === 1) {
          await keyboard.type(String(input.key));
          return;
        }
        if (key === undefined) throw new Error(`不支持的按键：${input.key}`);
        try {
          if (modKeys.length) await keyboard.pressKey(...modKeys, key);
          else await keyboard.pressKey(key);
        } finally {
          try {
            if (modKeys.length) await keyboard.releaseKey(key, ...modKeys.slice().reverse());
            else await keyboard.releaseKey(key);
          } catch { /* ignore */ }
        }
        break;
      }
      case 'keyDown':
      case 'keyUp': {
        const key = this.toKey(input.code);
        if (key === undefined) throw new Error(`不支持的按键：${input.code}`);
        if (input.type === 'keyDown') await keyboard.pressKey(key);
        else await keyboard.releaseKey(key);
        break;
      }
    }
  }

  private toKey(name: string): any {
    const key = this.nut.Key as Record<string, number>;
    let mapped = CODE_TO_KEY[String(name || '')] || String(name || '');
    if (process.platform !== 'darwin') {
      if (mapped === 'LeftCmd') mapped = process.platform === 'win32' ? 'LeftWin' : 'LeftMeta';
      if (mapped === 'RightCmd') mapped = process.platform === 'win32' ? 'RightWin' : 'RightMeta';
    }
    return key[mapped];
  }

  /** 把目标应用带到前台；失败时如实返回，避免 AI 误以为聚焦成功 */
  async focusAgent(agent: AppAgent | undefined): Promise<{ ok: boolean; detail: string }> {
    return this.mutex.run(async () => {
      const unsafeTarget = agent?.focus?.target;
      if (!unsafeTarget) return { ok: true, detail: '未配置聚焦目标，沿用当前前台窗口' };
      const target = sanitizeFocusTarget(unsafeTarget);
      if (!target) return { ok: false, detail: '聚焦目标包含不允许的字符，已拒绝' };
      const match = agent?.focus?.match || (process.platform === 'darwin' ? 'name' : 'title');
      let result: { ok: boolean; stderr: string };
      if (process.platform === 'darwin') {
        const script = match === 'bundle'
          ? `tell application "System Events" to set frontmost of (first application process whose bundle identifier is "${target}") to true`
          : `tell application "${target}" to activate`;
        result = await runCommand('osascript', ['-e', script]);
      } else if (process.platform === 'win32') {
        // PowerShell -like 通配符里的特殊字符用方括号转义，target 已限制为安全字符
        result = await runCommand('powershell', ['-NoProfile', '-Command',
          `$p = Get-Process | Where-Object { $_.MainWindowTitle -like "*${target}*" -or $_.ProcessName -like "*${target}*" } | Select-Object -First 1; if ($p) { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id) }`]);
      } else {
        result = await runCommand('wmctrl', ['-a', target]);
      }
      return result.ok
        ? { ok: true, detail: `已聚焦：${target}` }
        : { ok: false, detail: `聚焦失败：${target}（${result.stderr.slice(0, 200) || '命令执行失败'}）` };
    });
  }

  /** 启动一个应用（绝对路径或系统命令），不使用 shell 拼接，避免命令注入 */
  async launchApp(pathOrCommand: string): Promise<{ ok: boolean; detail: string }> {
    const target = String(pathOrCommand || '').trim();
    if (!target) return { ok: false, detail: '未配置启动路径' };
    return this.mutex.run(async () => {
      try {
        const { spawn } = require('child_process') as typeof import('child_process');
        if (process.platform === 'darwin') {
          // open 接受 .app 包路径 / 应用名 / 文件路径
          const child = spawn('open', [target], { detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
        } else if (process.platform === 'win32') {
          const child = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', shell: false });
          child.on('error', () => {});
          child.unref();
        } else {
          const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
        }
        return { ok: true, detail: `已请求启动：${target}` };
      } catch (err: any) {
        return { ok: false, detail: `启动失败：${err?.message || String(err)}` };
      }
    });
  }

  /** 通过系统命令读取剪贴板（键鼠复制后使用） */
  async readClipboard(): Promise<string> {
    if (process.platform === 'darwin') return (await runCommand('pbpaste', [])).stdout;
    if (process.platform === 'win32') return (await runCommand('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'])).stdout;
    return (await runCommand('xclip', ['-selection', 'clipboard', '-o'])).stdout;
  }

  /** 写入系统剪贴板 */
  async writeClipboard(text: string): Promise<void> {
    if (process.platform === 'darwin') {
      await new Promise<void>((resolve) => {
        const child = require('child_process').spawn('pbcopy');
        child.on('error', () => resolve());
        child.on('close', () => resolve());
        child.stdin.end(String(text || ''));
      });
    } else if (process.platform === 'win32') {
      // base64 传参，避免 here-string 边界（独占一行的 '@）导致命令注入
      const encoded = Buffer.from(String(text || ''), 'utf8').toString('base64');
      await runCommand('powershell', ['-NoProfile', '-Command',
        `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`]);
    } else {
      await new Promise<void>((resolve) => {
        const child = require('child_process').spawn('xclip', ['-selection', 'clipboard']);
        child.on('error', () => resolve());
        child.on('close', () => resolve());
        child.stdin.end(String(text || ''));
      });
    }
  }
}

export const desktopService = new DesktopService();
