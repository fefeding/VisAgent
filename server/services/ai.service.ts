/**
 * AI Agent 运行器：每个应用 Agent 有独立的对话上下文、任务队列和记忆。
 * 底层 Agent 循环、工具调度、上下文窗口由 @cicctencent/agent-core 提供。
 */
import * as crypto from 'crypto';
import {
  AgentEngine,
  ToolRegistry,
  ContextManager,
  SecurityGuard,
  createLLMProvider,
  extractTextFromContent,
} from '@cicctencent/agent-core';
import type {
  LLMProvider,
  AgentEvent as CoreAgentEvent,
  Message as CoreMessage,
  ContentPart,
  ToolContext as CoreToolContext,
  ToolDefinition as CoreToolDefinition,
  Hook,
} from '@cicctencent/agent-core';
import { configService } from './config.service';
import { workspaceService } from './workspace.service';
import { agentRegistry } from './agent-registry';
import { appResolver } from './app-resolver.service';
import { buildTools, type ToolContext, type ToolResult, type FrameMeta, type ToolDefinition } from '../tools';
import type { AgentEvent, AppAgent, ChatMessage, MessagePart } from '../types';

function id(): string {
  return crypto.randomUUID();
}

function now(): number {
  return Date.now();
}

/**
 * 按「assistant(tool_calls) + 其全部 tool 结果」为原子组裁剪历史，
 * 避免把 tool_call 与 tool 结果切散导致 OpenAI 协议 400。
 */
function trimMessageGroups(messages: ChatMessage[], max: number): ChatMessage[] {
  if (messages.length <= max) return messages;
  const groups: ChatMessage[][] = [];
  let pending: ChatMessage[] = [];
  for (const message of messages) {
    pending.push(message);
    if (message.role === 'assistant' && message.tool_calls?.length) continue;
    if (message.role === 'tool' && pending.some((m) => m.role === 'assistant')) continue;
    groups.push(pending);
    pending = [];
  }
  if (pending.length) groups.push(pending);
  const result: ChatMessage[] = [];
  for (const group of groups.slice().reverse()) {
    if (result.length + group.length > max) break;
    result.unshift(...group);
  }
  return result;
}

const SYSTEM_PROMPT = `你是 VisAgent，一个通过本机桌面 GUI 操作软件的 AI 助手。

你有稳定的工作规则：
1. 你正在操作的是「当前应用 Agent」绑定的软件。每次运行开始时系统会告诉你应用信息、已保存的流程记忆与未完成任务。
2. 操作屏幕前先调用 desktop_screenshot 查看现状；修改后再次截图确认结果。
3. desktop_screenshot 默认只截取当前 Agent 指向的应用窗口（按进程归属，含对话框/弹出层），不是全屏；图片坐标直接传给 desktop_click，工具会自动换算。只有需要任务栏或系统级对话框时才用 fullScreen=true。
4. 每次工具调用前系统已自动确保目标应用会话：未运行且配置了启动路径时会自动启动并指向，无需手动调用 desktop_launch_app。应用窗口被关闭后再次调用会自动重建会话。
5. 尽量用 desktop_copy_text / desktop_read_clipboard 读取文字而不是靠肉眼识别，减少错误。
6. 长文本输入用 desktop_paste（剪贴板），短文本用 desktop_type。
7. 坐标必须来自 desktop_screenshot 返回的图片像素，图片尺寸会一并给出。
8. 键鼠注入前先调用 desktop_focus 把会话指向的应用带到前台；不要假设目标窗口在前台。
9. 多步骤任务用 task_create / task_update 记录进度，让用户可见。
10. 当你摸索出一条可重复的路径（「在这个软件里做某事的固定步骤」），用 memory_remember_workflow 保存；复用已保存流程时用 memory_mark_workflow_used。用户明确告知的偏好/事实用 memory_remember_fact 保存。
11. 记忆和任务都是「当前应用独享」的，不要混入其它应用的信息。
12. 完成后用中文简洁汇报结果；无法完成时明确说明卡在哪一步、看到了什么。
13. 如果某个动作失败，先截图分析原因再重试，不要盲目重复 3 次以上。
14. 不要删除用户文件、不要提交代码、不要在未经确认的情况下执行不可逆操作。`;

export type EventSink = (event: AgentEvent) => void;

interface RunState {
  runId: string;
  aborted: boolean;
  controller: AbortController | null;
}

interface RunRuntime {
  agentId: string;
  agent: AppAgent;
  runId: string;
  config: ReturnType<typeof configService.get>;
  sink: EventSink;
  state: RunState;
  lastSignature: string;
  lastFrame: FrameMeta;
  iterations: number;
  assistantMessage?: ChatMessage;
  errorMessage?: string;
  errorMessageRef?: ChatMessage;
  emit: (type: AgentEvent['type'], data?: Record<string, unknown>) => void;
}

const MAX_PENDING_IMAGES = 2;

export class AIService {
  private runs = new Map<string, RunState>();
  private runtimes = new Map<string, RunRuntime>();
  private pendingImages = new Map<string, string[]>();

  private llmProvider?: LLMProvider;
  private toolRegistry: ToolRegistry;
  private contextManager: ContextManager;
  private securityGuard: SecurityGuard;
  private engine?: AgentEngine;
  private configSignature = '';

  constructor() {
    this.toolRegistry = new ToolRegistry();
    this.contextManager = new ContextManager();
    this.securityGuard = new SecurityGuard();
    this.registerTools();
  }

  get runningAgentIds(): string[] {
    return [...this.runs.keys()];
  }

  isRunning(agentId: string): boolean {
    return this.runs.has(agentId);
  }

  stop(agentId: string): boolean {
    const state = this.runs.get(agentId);
    if (!state) return false;
    state.aborted = true;
    state.controller?.abort();
    this.engine?.abort(agentId);
    return true;
  }

  private emit(sink: EventSink, agentId: string, type: AgentEvent['type'], runId: string, data?: Record<string, unknown>): void {
    sink({ type, agentId, runId, at: now(), data });
  }

  private registerTools(): void {
    for (const tool of buildTools()) {
      this.toolRegistry.register({
        definition: {
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters as CoreToolDefinition['function']['parameters'],
          },
        },
        executor: (args, ctx) => this.executeTool(tool, args, ctx),
        category: 'custom',
        concurrent: false,
      });
    }
  }

  private async executeTool(tool: ToolDefinition, args: Record<string, unknown>, coreCtx: CoreToolContext): Promise<string> {
    const runtime = this.runtimes.get(coreCtx.sessionId);
    if (!runtime) return `工具上下文已失效：${tool.name}`;

    // 所有 GUI 工具执行前确保应用会话：失效重建 / 未启动时自动拉起并指向
    const session = await appResolver.ensure(runtime.agent, { autoLaunch: true });
    if (!session) {
      runtime.emit('tool_result', {
        name: 'app_session',
        result: { content: `目标应用「${runtime.agent.name}」不可用：未运行且无法自动启动`, error: true },
      });
    }

    const ctx: ToolContext = {
      agentId: runtime.agentId,
      agent: runtime.agent,
      session,
      allowInput: runtime.config.allowInput,
      get lastSignature() { return runtime.lastSignature; },
      setLastSignature(value: string) { runtime.lastSignature = value; },
      get lastFrame() { return runtime.lastFrame; },
      setLastFrame(value: FrameMeta) { runtime.lastFrame = value; },
      emit: (type, data) => runtime.emit(type as AgentEvent['type'], data),
      aborted: () => runtime.state.aborted || coreCtx.abortSignal?.aborted === true,
    };

    let result: ToolResult;
    try {
      result = await tool.execute(args, ctx);
    } catch (err: any) {
      result = { content: `工具执行失败：${err?.message || String(err)}`, error: true };
    }

    if (result.images?.length && runtime.config.ai.vision) {
      const queue = this.pendingImages.get(runtime.agentId) || [];
      this.pendingImages.set(runtime.agentId, [...queue, ...result.images].slice(-MAX_PENDING_IMAGES));
    }
    runtime.emit('tool_result', { name: tool.name, result });
    return result.content || (result.error ? '工具执行失败' : '');
  }

  private buildHooks(): Hook[] {
    return [{
      name: 'visagent-attach-screenshot',
      event: 'before_prompt_build',
      handler: async (ctx) => {
        const images = this.pendingImages.get(ctx.sessionId);
        if (!images?.length || !ctx.messages) return;
        this.pendingImages.delete(ctx.sessionId);
        const imageParts: ContentPart[] = images.map((source) => ({
          type: 'image',
          source,
          mimeType: source.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
        }));
        const lastTool = [...ctx.messages].reverse().find((m) => m.role === 'tool');
        if (lastTool) {
          const parts: ContentPart[] = Array.isArray(lastTool.content)
            ? lastTool.content
            : [{ type: 'text', text: typeof lastTool.content === 'string' ? lastTool.content : '' }];
          lastTool.content = [...parts, ...imageParts];
        } else {
          ctx.messages.push({
            role: 'user',
            content: [{ type: 'text', text: '[应用窗口截图]' }, ...imageParts],
          });
        }
      },
    }];
  }

  private configSignatureOf(config: ReturnType<typeof configService.get>): string {
    const ai = config.ai;
    return [
      ai.provider, ai.baseUrl, ai.apiKey, ai.apiKeyHeader || '', ai.model,
      ai.temperature, ai.maxTokens, ai.maxIterations,
    ].join('\u0000');
  }

  private ensureEngine(config: ReturnType<typeof configService.get>): AgentEngine {
    const signature = this.configSignatureOf(config);
    if (!this.engine || this.configSignature !== signature) {
      const ai = config.ai;
      this.llmProvider = createLLMProvider({
        provider: ai.provider || 'openai',
        model: ai.model,
        apiKey: ai.apiKey,
        baseUrl: ai.baseUrl,
        temperature: ai.temperature,
        maxTokens: ai.maxTokens,
        timeout: 120000,
      });
      this.engine = new AgentEngine({
        llmProvider: this.llmProvider,
        toolRegistry: this.toolRegistry,
        contextManager: this.contextManager,
        securityGuard: this.securityGuard,
        basePrompt: SYSTEM_PROMPT,
        maxIterations: Math.max(1, Math.min(200, Number(ai.maxIterations) || 40)),
        maxMessages: 100,
        llmTimeout: 120000,
        toolTimeout: 120000,
        hooks: this.buildHooks(),
      });
      this.configSignature = signature;
    }
    return this.engine;
  }

  /**
   * 启动一次 Agent 运行。用户消息先落盘，然后交给 agent-core 执行工具循环。
   */
  async run(agentId: string, userText: string, sink: EventSink): Promise<{ ok: boolean; error?: string; runId: string }> {
    const agent = agentRegistry.get(agentId);
    if (!agent) return { ok: false, error: '应用 Agent 不存在', runId: '' };
    if (!agent.enabled) return { ok: false, error: '应用 Agent 已停用', runId: '' };
    if (this.runs.has(agentId)) return { ok: false, error: '该应用正在执行中，请先停止', runId: '' };

    const runId = id();
    const controller = new AbortController();
    const state: RunState = { runId, aborted: false, controller };
    this.runs.set(agentId, state);
    this.pendingImages.delete(agentId);
    this.emit(sink, agentId, 'run_start', runId, { text: userText });

    // run_end 必须和 run_start 严格配对：即使配置错误或用户在引擎初始化前停止，也要让 UI 解除运行态。
    let runEnded = false;
    const finish = (result: { ok: boolean; error?: string; cancelled?: boolean }): void => {
      if (runEnded) return;
      runEnded = true;
      this.emit(sink, agentId, 'run_end', runId, {
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        ...(result.cancelled ? { cancelled: true } : {}),
        ...(runtime ? { iterations: runtime.iterations } : {}),
      });
    };

    let engine: AgentEngine | undefined;
    let runtime: RunRuntime | undefined;

    try {
      const config = configService.get();
      if (!config.ai.apiKey) throw new Error('尚未配置 AI API Key，请先在设置中填写');

      const userMessage: ChatMessage = {
        id: id(), role: 'user', content: String(userText || ''), at: now(), display: true,
      };
      workspaceService.appendMessages(agentId, [userMessage]);
      this.emit(sink, agentId, 'message', runId, { message: userMessage });

      const conversation = workspaceService.getConversation(agentId);
      // 当前用户消息也要写入 engine history：agent-core 只把它作为本轮 userMessage 发给模型，
      // 不会自动追加到 history，否则落盘时会丢失这条消息。
      const history = trimMessageGroups(conversation.messages, 100);
      engine = this.ensureEngine(config);
      engine.setHistory(agentId, this.toCoreMessages(history));

      runtime = {
        agentId,
        agent,
        runId,
        config,
        sink,
        state,
        lastSignature: '',
        lastFrame: { originX: 0, originY: 0, scale: 1, scope: 'screen' },
        iterations: 0,
        emit: (type, data) => this.emit(sink, agentId, type, runId, data),
      };
      this.runtimes.set(agentId, runtime);

      const systemPromptOverride = this.buildSystemPromptOverride(agent, config);
      const stream = engine.run({
        sessionId: agentId,
        message: String(userText || ''),
        context: {
          sessionId: agentId,
          custom: { visagent: runtime },
        },
        abortSignal: controller.signal,
        systemPromptOverride,
      });

      for await (const coreEvent of stream) {
        this.handleCoreEvent(coreEvent, runtime);
      }

      if (state.aborted) {
        this.cancelRunningTasks(agentId);
        finish({ ok: false, cancelled: true });
        return { ok: false, error: '用户已停止', runId };
      }
      if (runtime.errorMessage) {
        finish({ ok: false, error: runtime.errorMessage });
        return { ok: false, error: runtime.errorMessage, runId };
      }
      finish({ ok: true });
      return { ok: true, runId };
    } catch (err: any) {
      const message = String(err?.message || err).slice(0, 500);
      if (state.aborted) {
        this.cancelRunningTasks(agentId);
        finish({ ok: false, cancelled: true });
        return { ok: false, error: '用户已停止', runId };
      }
      const errorMessage: ChatMessage = {
        id: id(), role: 'assistant', content: `运行失败：${message}`, at: now(), display: true,
      };
      workspaceService.appendMessages(agentId, [errorMessage]);
      this.emit(sink, agentId, 'message', runId, { message: errorMessage });
      this.emit(sink, agentId, 'error', runId, { message });
      if (runtime) {
        runtime.errorMessage = message;
        runtime.errorMessageRef = errorMessage;
      }
      finish({ ok: false, error: message });
      return { ok: false, error: message, runId };
    } finally {
      this.runtimes.delete(agentId);
      this.pendingImages.delete(agentId);
      if (engine && !state.aborted) {
        try {
          const saved = this.toPersistedChatMessages(engine.getHistorySnapshot(agentId));
          if (runtime?.errorMessageRef) saved.push(runtime.errorMessageRef);
          workspaceService.saveConversation(agentId, saved);
        } catch { /* 持久化失败不影响本次响应 */ }
      }
      this.runs.delete(agentId);
    }
  }

  private handleCoreEvent(event: CoreAgentEvent, runtime: RunRuntime): void {
    switch (event.type) {
      case 'thinking':
        break;
      case 'tool_call':
        runtime.emit('tool_call', { name: event.tool, tool: event.tool, args: event.args, callId: event.callId });
        break;
      case 'message':
        break;
      case 'done': {
        runtime.iterations = event.iterations || 0;
        if (!runtime.assistantMessage && event.content) {
          const message: ChatMessage = {
            id: id(), role: 'assistant', content: event.content, at: now(), display: true,
            meta: { iterations: runtime.iterations, usage: event.usage },
          };
          runtime.assistantMessage = message;
          runtime.emit('message', { message });
        }
        break;
      }
      case 'error': {
        if (runtime.state.aborted) break;
        runtime.errorMessage = String(event.error || 'Agent 运行出错').slice(0, 500);
        const message: ChatMessage = {
          id: id(), role: 'assistant', content: `运行失败：${runtime.errorMessage}`, at: now(), display: true,
        };
        runtime.errorMessageRef = message;
        workspaceService.appendMessages(runtime.agentId, [message]);
        runtime.emit('message', { message });
        runtime.emit('error', { message: runtime.errorMessage });
        break;
      }
      default:
        break;
    }
  }

  private cancelRunningTasks(agentId: string): void {
    for (const task of workspaceService.getTasks(agentId).tasks) {
      if (task.status === 'running') {
        workspaceService.updateTask(agentId, task.id, { status: 'cancelled', result: '用户停止运行' });
      }
    }
  }

  private buildSystemPromptOverride(agent: AppAgent, config: ReturnType<typeof configService.get>): string {
    const memory = workspaceService.memoryDigest(agent.id);
    const tasks = workspaceService.getTasks(agent.id).tasks
      .filter((t) => t.status === 'running' || t.status === 'pending')
      .slice(0, 12);
    return [
      '=== 当前应用 Agent ===',
      workspaceService.describeAgent(agent),
      '',
      '=== 该应用已保存的记忆 ===',
      memory || '（暂无）',
      '',
      '=== 该应用进行中的任务 ===',
      tasks.length ? tasks.map((t) => `[${t.status}] ${t.id.slice(0, 8)} ${t.title}: ${t.goal}`).join('\n') : '（暂无）',
      '',
      config.ai.vision
        ? '你可以看到工具返回的截图，请结合截图判断。'
        : '当前未启用视觉输入，截图只返回文字描述。',
    ].filter(Boolean).join('\n');
  }

  private chatContentToCore(content: string | MessagePart[]): string | ContentPart[] {
    if (typeof content === 'string') return content;
    return content.map((part): ContentPart => part.type === 'image_url'
      ? {
          type: 'image',
          source: part.image_url.url,
          mimeType: part.image_url.url.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
          detail: part.image_url.detail,
        }
      : { type: 'text', text: part.text });
  }

  private toCoreMessages(messages: ChatMessage[]): CoreMessage[] {
    return messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: this.chatContentToCore(m.content),
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        ...(m.name ? { name: m.name } : {}),
      }));
  }

  private coreContentToChat(content: string | ContentPart[] | null): string | MessagePart[] {
    if (typeof content === 'string') return content;
    if (!content) return '';
    const parts: MessagePart[] = [];
    for (const part of content) {
      if (part.type === 'text') parts.push({ type: 'text', text: part.text });
      else if (part.type === 'image') parts.push({ type: 'text', text: '[image]' });
      else parts.push({ type: 'text', text: `[file: ${part.filename}]` });
    }
    return parts;
  }

  private toPersistedChatMessages(messages: CoreMessage[]): ChatMessage[] {
    const result: ChatMessage[] = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      const text = extractTextFromContent(m.content).trim();
      // agent-core 的 continuation / max-iterations 提示是运行时注入，不应作为用户消息落盘。
      if (m.role === 'user' && /^\[SYSTEM:/i.test(text)) continue;
      // 纯 tool_call 消息不展示成空气泡；工具结果仍保留在上下文里。
      if (m.role === 'assistant' && !text && !m.tool_calls?.length) continue;
      // continuation nudge 可能让模型重复输出同一段最终答复，只保留首条。
      if (m.role === 'assistant' && text) {
        const lastAssistant = [...result].reverse().find((item) => item.role === 'assistant');
        const lastText = lastAssistant
          ? typeof lastAssistant.content === 'string'
            ? lastAssistant.content.trim()
            : lastAssistant.content.map((part) => part.type === 'text' ? part.text : '').join('').trim()
          : '';
        if (lastText === text) continue;
      }
      result.push({
        id: id(),
        role: m.role,
        content: this.coreContentToChat(m.content),
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        ...(m.name ? { name: m.name } : {}),
        at: now(),
        display: m.role !== 'tool' && !(m.role === 'assistant' && !text),
      });
    }
    return result;
  }
}

export const aiService = new AIService();
