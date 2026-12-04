/**
 * GUI 工具的纯 schema 定义：MCP stdio server 与内置 Agent 共用，避免协议漂移。
 * 本文件不得引入任何第三方模块或服务端单例，方便打包进 VS Code 扩展。
 */
export interface GuiToolSchema {
  name: string;
  description: string;
  parameters: any;
  annotations: Record<string, boolean>;
}

const readonly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const action = { readOnlyHint: false, idempotentHint: false, openWorldHint: false };
const idempotent = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };

export const GUI_TOOL_SCHEMAS: GuiToolSchema[] = [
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
  },
  {
    name: 'desktop_copy_text',
    description: 'Select all text in the focused application (Cmd/Ctrl+A), copy it (Cmd/Ctrl+C), and read the system clipboard. Great for reading text from an app without OCR.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    annotations: action,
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
  },
  {
    name: 'desktop_read_clipboard',
    description: 'Read current system clipboard text.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readonly,
  },
  {
    name: 'desktop_focus',
    description: 'Bring the current app (this agent’s target application) to the foreground before operating. Returns the focus result.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    annotations: idempotent,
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
  },
  {
    name: 'desktop_list_windows',
    description: 'List visible application windows with titles and desktop coordinates. Useful when the app window cannot be found automatically or a child dialog needs a custom title keyword.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readonly,
  },
];

export const GUI_TOOL_NAMES = new Set(GUI_TOOL_SCHEMAS.map((tool) => tool.name));
