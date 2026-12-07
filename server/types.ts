/** 全局共享类型：后端服务与 AI 工具层共用 */

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface TextPart {
  type: 'text';
  text: string;
}
export interface ImagePart {
  type: 'image_url';
  image_url: { url: string; detail?: 'low' | 'high' | 'auto' };
}
export type MessagePart = TextPart | ImagePart;

export interface ChatMessage {
  id: string;
  role: MessageRole;
  /** 兼容纯文本与多模态（截图）内容 */
  content: string | MessagePart[];
  /** OpenAI function-calling 字段 */
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
  at: number;
  /** 是否在 UI 对话面板展示（system 注入与压缩摘要不展示） */
  display?: boolean;
  /** UI 元信息：例如本次运行使用的模型 / token 估算 */
  meta?: Record<string, unknown>;
}

/** 一个被托管的软件应用 = 一个独立 Agent */
export interface AppAgent {
  id: string;
  name: string;
  /** 应用分类标签，如「浏览器」「IM」「IDE」 */
  category?: string;
  description?: string;
  /** UI 展示色 / emoji */
  color?: string;
  emoji?: string;
  /**
   * 聚焦策略：在执行 GUI 动作前把该应用带到前台。
   * macOS: AppleScript bundle id / 应用名；Windows: 进程名 / 窗口标题；Linux: wmctrl 名称。
   * 留空则只做屏幕操作，不主动切换窗口。
   */
  focus?: {
    /** macos app name / windows process name / wmctrl window title */
    target: string;
    /** 可选：更精确的匹配方式 */
    match?: 'name' | 'bundle' | 'title' | 'process';
  };
  /** 自定义窗口标题关键词（主窗口 + 子界面），用于最小范围截图；留空则用 focus.target */
  captureWindowTitles?: string[];
  /** 应用身份（稳定标识；旧 Agent 会根据 focus/launchPath 自动推导） */
  app?: AppIdentity;
  /** 应用启动路径（可执行文件 / .app / 快捷方式）；配置后 Agent 运行前会自动启动并指向它 */
  launchPath?: string;
  /** agent 是否启用（停用后不能再启动对话） */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 应用身份：稳定标识一个应用，不依赖窗口标题 */
export interface AppIdentity {
  /** macOS bundle id，最精确 */
  bundleId?: string;
  /** 应用 / 进程名 */
  name?: string;
  /** 可执行文件 / .app 包路径 */
  path?: string;
}

/** 属于某个应用进程的可见窗口（逻辑桌面坐标） */
export interface AppWindow {
  title: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 截图范围：主窗口 + 子窗口的最小包围盒 */
export interface CaptureRegion {
  left: number;
  top: number;
  width: number;
  height: number;
  windows: string[];
}

/** 解析后的应用会话：Agent 所有 GUI 操作的唯一目标 */
export interface AppSession {
  agentId: string;
  identity: AppIdentity;
  pid: number;
  name: string;
  bundleId?: string;
  path?: string;
  windows: AppWindow[];
  /** 所有窗口的最小包围盒；无窗口时为 null，退化为全屏 */
  region: CaptureRegion | null;
  /** 本次会话是否由 VisAgent 启动（决定能否 stop/restart） */
  launchedByUs: boolean;
  since: number;
}

/** UI 展示用的会话状态 */
export interface AppStatus {
  session: AppSession | null;
  running: boolean;
  message: string;
}

/** 系统中已安装的应用（供 Agent 配置时选择） */
export interface InstalledApp {
  name: string;
  /** macOS bundle id（可得时） */
  bundleId?: string;
  path: string;
}

/** 系统中可枚举的运行中应用（供 UI 选择身份） */
export interface RunningApp {
  pid: number;
  name: string;
  bundleId?: string;
  path?: string;
  windowTitles: string[];
}

export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

/** 每个应用独立任务队列中的任务 */
export interface AgentTask {
  id: string;
  agentId: string;
  title: string;
  goal: string;
  status: TaskStatus;
  /** Agent 执行计划出的步骤 */
  steps: string[];
  /** 执行结果 / 失败原因 */
  result?: string;
  /** 触发该任务的对话消息 id */
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/** 操作路径记忆：用户/Agent 在该软件里摸索出的可复用流程 */
export interface WorkflowMemory {
  id: string;
  goal: string;
  steps: string[];
  hints?: string[];
  createdAt: number;
  updatedAt: number;
  saveCount: number;
  useCount: number;
}

/** 每个应用独立的长期记忆片段（事实/偏好） */
export interface FactMemory {
  id: string;
  content: string;
  category?: string;
  importance: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentMemoryFile {
  version: 1;
  agentId: string;
  workflows: WorkflowMemory[];
  facts: FactMemory[];
}

export interface AgentConversationFile {
  version: 1;
  agentId: string;
  messages: ChatMessage[];
  /** 最近一次执行的摘要（上下文压缩用） */
  summary?: string;
  updatedAt: number;
}

export interface AgentTasksFile {
  version: 1;
  agentId: string;
  tasks: AgentTask[];
  updatedAt: number;
}

export interface AIConfig {
  provider: 'openai';
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 兼容部分供应商需要显式传的 id */
  apiKeyHeader?: string;
  temperature: number;
  maxTokens: number;
  maxIterations: number;
  /** 视觉定位兜底：截图是否发给模型 */
  vision: boolean;
  updatedAt: number;
}

export interface ServerConfig {
  ai: AIConfig;
  /** 是否允许 AI 注入键鼠（默认 true；UI 可关） */
  allowInput: boolean;
  /** 单帧截图最长边，控制图像 token */
  maxImageEdge: number;
}

export type AgentEventType =
  | 'run_start'
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'task_update'
  | 'memory_update'
  | 'run_end'
  | 'error';

export interface AgentEvent {
  type: AgentEventType;
  agentId: string;
  at: number;
  runId?: string;
  data?: Record<string, unknown>;
}
