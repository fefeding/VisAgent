/**
 * AI 工具定义的唯一来源：工具名、schema、method 映射集中在这里。
 * 内置 Agent 与（未来的）MCP 入口共用同一份定义，避免协议漂移。
 */
import { desktopService } from './services/desktop.service';
import { appResolver } from './services/app-resolver.service';
import { workspaceService } from './services/workspace.service';
import type { AppAgent } from './types';

export type ToolResult = {
  content: string;
  /** base64 PNG（无 data: 前缀），由 Agent 循环转成多模态 image part */
  images?: string[];
  error?: boolean;
  /** 结构化数据，供 UI 事件展示 */
  data?: Record<string, unknown>;
};

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: any;
  annotations: Record<string, boolean>;
  execute: (args: any, ctx: ToolContext) => Promise<ToolResult>;
}

export interface FrameMeta {
  originX: number;
  originY: number;
  scale: number;
  scope: 'screen' | 'app';
}

export interface ToolContext {
  agentId: string;
  /** 当前应用 Agent（用于聚焦策略 / 窗口裁剪） */
  agent?: AppAgent;
  /** 本轮解析出的应用会话；由执行器在工具调用前 ensure，截图范围来自它 */
  session?: import('./types').AppSession | null;
  /** 是否允许注入键鼠（UI 可关闭） */
  allowInput: boolean;
  /** 当前截图去重签名 */
  lastSignature: string;
  setLastSignature: (signature: string) => void;
  /** 最近一次截图的坐标元数据，用于把图片坐标换算为桌面坐标 */
  lastFrame: FrameMeta;
  setLastFrame: (meta: FrameMeta) => void;
  emit: (type: string, data: Record<string, unknown>) => void;
  /** 当前运行是否已中止（sleep 需要响应） */
  aborted: () => boolean;
}

const readonly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const action = { readOnlyHint: false, idempotentHint: false, openWorldHint: false };
const idempotent = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };

function imageDataUrl(base64: string): string {
  return base64.startsWith('data:') ? base64 : `data:image/png;base64,${base64}`;
}

function sleep(ms: number, aborted?: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const check = setInterval(() => {
      if (aborted?.()) {
        clearTimeout(timer);
        clearInterval(check);
        reject(new Error('用户已停止本次运行'));
      }
    }, 100);
    setTimeout(() => clearInterval(check), ms);
  });
}

/** 把截图中的图片坐标换算为桌面逻辑坐标 */
function toDesktop(args: any, ctx: ToolContext): { x: number; y: number } {
  const { originX, originY, scale } = ctx.lastFrame;
  return {
    x: Math.round(originX + Number(args.x) / scale),
    y: Math.round(originY + Number(args.y) / scale),
  };
}

export function buildTools(): ToolDefinition[] {
  return [
    {
      name: 'desktop_screenshot',
      description: 'Capture the current application window (including overlapping child dialogs) with the smallest possible bounding box, NOT the whole desktop. If the app has no visible window, falls back to full screen. Coordinates in the returned image are relative to the image; pass them directly to desktop_click. Set fullScreen=true only when you need the entire desktop (e.g. taskbar/system dialogs).',
      parameters: {
        type: 'object',
        properties: {
          dedupe: { type: 'boolean', description: 'Skip image if screen unchanged since last screenshot.' },
          maxEdge: { type: 'integer', minimum: 320, maximum: 4096, description: 'Max edge of returned image; downscale large windows.' },
          fullScreen: { type: 'boolean', description: 'Capture the entire desktop instead of the app window.' },
        },
        additionalProperties: false,
      },
      annotations: readonly,
      execute: async (args, ctx) => {
        const region = args?.fullScreen ? null : (ctx.session?.region || null);
        const frame = await desktopService.captureFrame(Number(args?.maxEdge) || 0, region);
        if (!frame) return { content: '截图失败：桌面不可用或权限未授予', error: true };
        if (args?.dedupe && frame.signature === ctx.lastSignature) {
          return { content: `画面未变化（${frame.width}x${frame.height}），已跳过图片。`, data: { width: frame.width, height: frame.height, deduped: true } };
        }
        ctx.setLastSignature(frame.signature);
        ctx.setLastFrame({ originX: frame.originX, originY: frame.originY, scale: frame.scale, scope: frame.scope });
        const scopeText = frame.scope === 'app'
          ? `应用窗口（含子界面）截图，窗口：${(frame.windows || []).join('、') || '未知'}，桌面原点 (${frame.originX},${frame.originY})`
          : '全屏截图';
        return {
          content: `${scopeText} ${frame.width}x${frame.height}；图片坐标可直接用于 desktop_click`,
          images: [imageDataUrl(frame.data)],
          data: { width: frame.width, height: frame.height, scope: frame.scope, originX: frame.originX, originY: frame.originY, scale: frame.scale, windows: frame.windows },
        };
      },
    },
    {
      name: 'desktop_click',
      description: 'Click at image coordinates from desktop_screenshot (the tool converts them to desktop coordinates automatically). Set screenshot=true to capture the screen immediately after clicking (fuses click + observe into one call).',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          doubleClick: { type: 'boolean' },
          screenshot: { type: 'boolean' },
        },
        required: ['x', 'y'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法点击', error: true };
        const point = toDesktop(args, ctx);
        await desktopService.applyInput({
          type: 'click',
          x: point.x, y: point.y,
          button: args.button || 'left',
          doubleClick: Boolean(args.doubleClick),
        });
        ctx.emit('tool_call', { tool: 'desktop_click', x: point.x, y: point.y });
        if (!args.screenshot) return { content: `已点击 (${point.x}, ${point.y})（桌面坐标）` };
        const frame = await desktopService.captureFrame(0, ctx.lastFrame.scope === 'app' ? (ctx.session?.region || null) : null);
        if (!frame) return { content: `已点击 (${point.x}, ${point.y})，但后续截图失败` };
        ctx.setLastSignature(frame.signature);
        ctx.setLastFrame({ originX: frame.originX, originY: frame.originY, scale: frame.scale, scope: frame.scope });
        return {
          content: `已点击 (${point.x}, ${point.y})，操作后截图 ${frame.width}x${frame.height}`,
          images: [imageDataUrl(frame.data)],
        };
      },
    },
    {
      name: 'desktop_type',
      description: 'Type text into the focused application via system keyboard. Newlines are supported. Prefer clipboard paste for long text.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法输入', error: true };
        await desktopService.applyInput({ type: 'type', text: String(args.text || '') });
        return { content: `已输入 ${String(args.text || '').length} 个字符` };
      },
    },
    {
      name: 'desktop_key',
      description: 'Press a key or shortcut. Use modifiers for combinations, e.g. {key:"v", modifiers:["meta"]} on macOS or ["ctrl"] on Windows/Linux.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key name such as Return, Escape, Tab, a, F5' },
          modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] } },
        },
        required: ['key'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法按键', error: true };
        await desktopService.applyInput({ type: 'key', key: String(args.key), modifiers: args.modifiers || [] });
        return { content: `已按键 ${(args.modifiers || []).join('+')}${args.modifiers?.length ? '+' : ''}${args.key}` };
      },
    },
    {
      name: 'desktop_scroll',
      description: 'Scroll the mouse wheel at current pointer position. deltaY>0 scrolls down, deltaY<0 scrolls up.',
      parameters: {
        type: 'object',
        properties: {
          deltaY: { type: 'number' },
          deltaX: { type: 'number' },
        },
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法滚动', error: true };
        await desktopService.applyInput({ type: 'scroll', deltaY: Number(args.deltaY) || 0, deltaX: Number(args.deltaX) || 0 });
        return { content: '已滚动' };
      },
    },
    {
      name: 'desktop_copy_text',
      description: 'Select all text in the focused application (Cmd/Ctrl+A), copy it (Cmd/Ctrl+C), and read the system clipboard. Great for reading text from an app without OCR.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: action,
      execute: async (_args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法复制', error: true };
        const meta = process.platform === 'darwin' ? 'meta' : 'ctrl';
        await desktopService.applyInput({ type: 'key', key: 'a', modifiers: [meta] });
        await sleep(80, ctx.aborted);
        await desktopService.applyInput({ type: 'key', key: 'c', modifiers: [meta] });
        await sleep(120, ctx.aborted);
        const text = await desktopService.readClipboard();
        return { content: text ? `剪贴板文本：\n${text}` : '剪贴板为空或读取失败' };
      },
    },
    {
      name: 'desktop_paste',
      description: 'Write text to system clipboard and paste it into the focused application (Cmd/Ctrl+V). Use for long text to avoid typing errors.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      annotations: idempotent,
      execute: async (args, ctx) => {
        if (!ctx.allowInput) return { content: '键鼠注入已被用户关闭，无法粘贴', error: true };
        await desktopService.writeClipboard(String(args.text || ''));
        const meta = process.platform === 'darwin' ? 'meta' : 'ctrl';
        await desktopService.applyInput({ type: 'key', key: 'v', modifiers: [meta] });
        return { content: `已粘贴 ${String(args.text || '').length} 个字符` };
      },
    },
    {
      name: 'desktop_read_clipboard',
      description: 'Read current system clipboard text.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: readonly,
      execute: async () => {
        const text = await desktopService.readClipboard();
        return { content: text ? `剪贴板文本：\n${text}` : '剪贴板为空或读取失败' };
      },
    },
    {
      name: 'desktop_focus',
      description: 'Bring the current app (this agent’s target application) to the foreground before operating. Returns the focus result.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: idempotent,
      execute: async (_args, ctx) => {
        const result = await desktopService.focusSession(ctx.session || null);
        ctx.emit('tool_call', { tool: 'desktop_focus', result });
        return { content: result.detail, error: !result.ok };
      },
    },
    {
      name: 'desktop_launch_app',
      description: 'Launch an application by absolute path / .app bundle / command. Use when the target app is not running; the agent may have a configured launchPath. Only call this when the user asks to start the app or the task clearly requires it.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: idempotent,
      execute: async (args, ctx) => {
        const result = await desktopService.launchApp(String(args.path || ctx.agent?.launchPath || ''));
        if (result.ok && ctx.agent) {
          const session = await appResolver.ensure(ctx.agent, { autoLaunch: false });
          ctx.emit('tool_call', { tool: 'desktop_launch_app', result, session });
          return { content: session ? `${result.detail}；已指向 ${session.name}（PID ${session.pid}）` : `${result.detail}；暂未识别到应用窗口`, error: false };
        }
        ctx.emit('tool_call', { tool: 'desktop_launch_app', result });
        return { content: result.detail, error: !result.ok };
      },
    },
    {
      name: 'desktop_wait',
      description: 'Wait for a number of milliseconds for the UI to settle.',
      parameters: {
        type: 'object',
        properties: { ms: { type: 'integer', minimum: 100, maximum: 30000 } },
        required: ['ms'],
        additionalProperties: false,
      },
      annotations: readonly,
      execute: async (args, ctx) => {
        const ms = Math.max(100, Math.min(30000, Number(args.ms) || 500));
        await sleep(ms, ctx.aborted);
        return { content: `已等待 ${ms}ms` };
      },
    },
    {
      name: 'desktop_list_windows',
      description: 'List visible application windows with titles and desktop coordinates. Useful when the app window cannot be found automatically or a child dialog needs a custom title keyword.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: readonly,
      execute: async () => {
        const windows = await desktopService.listWindows();
        return {
          content: windows.length
            ? windows.map((w) => `[${w.id}] ${w.title || '(无标题)'} @ (${w.left},${w.top}) ${w.width}x${w.height}`).join('\n')
            : '未枚举到可见窗口',
        };
      },
    },
    // ---- 任务管理：每个应用独立任务队列 ----
    {
      name: 'task_create',
      description: 'Create a task in this app’s independent task queue. Use for multi-step work that should be tracked in the Tasks panel.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          goal: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'goal'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        const task = workspaceService.createTask(ctx.agentId, {
          title: String(args.title || ''), goal: String(args.goal || ''), steps: args.steps || [],
        });
        ctx.emit('task_update', { task });
        return { content: `已创建任务 ${task.id}：${task.title}`, data: { taskId: task.id } };
      },
    },
    {
      name: 'task_update',
      description: 'Update a task status/steps/result. Status: pending, running, done, failed, cancelled.',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'cancelled'] },
          steps: { type: 'array', items: { type: 'string' } },
          result: { type: 'string' },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        const task = workspaceService.updateTask(ctx.agentId, String(args.taskId), {
          ...(args.status ? { status: args.status } : {}),
          ...(Array.isArray(args.steps) ? { steps: args.steps.map(String) } : {}),
          ...(args.result !== undefined ? { result: String(args.result) } : {}),
        });
        if (!task) return { content: `任务 ${args.taskId} 不存在`, error: true };
        ctx.emit('task_update', { task });
        return { content: `任务 ${task.id} 状态更新为 ${task.status}` };
      },
    },
    {
      name: 'task_list',
      description: 'List tasks in this app’s task queue (most recent first).',
      parameters: {
        type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false,
      },
      annotations: readonly,
      execute: async (args, ctx) => {
        const tasks = workspaceService.getTasks(ctx.agentId).tasks.slice(0, Number(args?.limit) || 20);
        return {
          content: tasks.length ? tasks.map((t) => `[${t.status}] ${t.id.slice(0, 8)} ${t.title}${t.result ? ` — ${t.result}` : ''}`).join('\n') : '当前没有任务',
        };
      },
    },
    // ---- 记忆：每个应用独立记忆空间 ----
    {
      name: 'memory_remember_workflow',
      description: 'Save a reusable operation workflow for THIS app (goal + ordered steps + hints). Use after discovering a working path through the UI so future sessions can reuse it.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          hints: { type: 'array', items: { type: 'string' } },
        },
        required: ['goal', 'steps'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        const entry = workspaceService.rememberWorkflow(ctx.agentId, {
          goal: String(args.goal || ''), steps: (args.steps || []).map(String), hints: (args.hints || []).map(String),
        });
        ctx.emit('memory_update', { kind: 'workflow', entry });
        return { content: `已记住流程（${entry.steps.length} 步）：${entry.goal}` };
      },
    },
    {
      name: 'memory_list_workflows',
      description: 'List saved workflows for this app, ordered by use count.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: readonly,
      execute: async (_args, ctx) => {
        const workflows = workspaceService.getMemory(ctx.agentId).workflows
          .slice().sort((a, b) => b.useCount - a.useCount);
        return {
          content: workflows.length
            ? workflows.map((w) => `[${w.id.slice(0, 8)}] ${w.goal}\n  步骤: ${w.steps.join(' → ')}\n  使用 ${w.useCount} 次`).join('\n')
            : '该应用还没有保存的流程记忆',
        };
      },
    },
    {
      name: 'memory_mark_workflow_used',
      description: 'Mark a saved workflow as used after successfully following it.',
      parameters: {
        type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        workspaceService.markWorkflowUsed(ctx.agentId, String(args.id));
        ctx.emit('memory_update', { kind: 'workflow_used', id: args.id });
        return { content: '已更新流程使用次数' };
      },
    },
    {
      name: 'memory_remember_fact',
      description: 'Remember a durable fact about this app or how the user works in it.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          category: { type: 'string' },
          importance: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['content'],
        additionalProperties: false,
      },
      annotations: action,
      execute: async (args, ctx) => {
        const fact = workspaceService.rememberFact(ctx.agentId, {
          content: String(args.content || ''), category: args.category, importance: args.importance,
        });
        ctx.emit('memory_update', { kind: 'fact', entry: fact });
        return { content: `已记住：${fact.content}` };
      },
    },
    {
      name: 'memory_list',
      description: 'List all memory (workflows + facts) for this app.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      annotations: readonly,
      execute: async (_args, ctx) => {
        const text = workspaceService.memoryDigest(ctx.agentId);
        return { content: text || '该应用还没有记忆' };
      },
    },
  ];
}

/** 精简版工具集：UI 手动控制与测试使用 */
export const TOOL_NAMES = buildTools().map((t) => t.name);
