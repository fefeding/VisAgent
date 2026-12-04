/**
 * AI Agent 运行器：每个应用 Agent 有独立的对话上下文、任务队列和记忆。
 * 使用 OpenAI 兼容 chat/completions function-calling 协议，截图作为 image_url 注入。
 */
import axios from 'axios';
import * as crypto from 'crypto';
import { desktopService } from './desktop.service';
import { configService } from './config.service';
import { workspaceService } from './workspace.service';
import { agentRegistry } from './agent-registry';
import { buildTools, type ToolContext, type ToolResult } from '../tools';
import type { AgentEvent, AppAgent, ChatMessage, MessagePart } from '../types';

function id(): string {
  return crypto.randomUUID();
}

function now(): number {
  return Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 按「assistant(tool_calls) + 其全部 tool 结果」为原子组裁剪历史，
 * 避免 slice(-100) 把 tool_call 与 tool 结果切散导致 OpenAI 协议 400。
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
3. desktop_screenshot 默认只截取当前应用的最小窗口范围（含重叠的子窗口/对话框），不是全屏；图片坐标直接传给 desktop_click，工具会自动换算。只有需要任务栏或系统级对话框时才用 fullScreen=true。
5. 尽量用 desktop_copy_text / desktop_read_clipboard 读取文字而不是靠肉眼识别，减少错误。
6. 长文本输入用 desktop_paste（剪贴板），短文本用 desktop_type。
7. 坐标必须来自 desktop_screenshot 返回的图片像素，图片尺寸会一并给出。
8. 键鼠注入如果需要先聚焦应用，调用 desktop_focus；不要假设目标窗口在前台。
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

export class AIService {
  private runs = new Map<string, RunState>();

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
    return true;
  }

  private emit(sink: EventSink, agentId: string, type: AgentEvent['type'], runId: string, data?: Record<string, unknown>): void {
    sink({ type, agentId, runId, at: now(), data });
  }

  /**
   * 启动一次 Agent 运行。用户消息会先落盘，然后进入 tool-calling 循环。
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
    this.emit(sink, agentId, 'run_start', runId, { text: userText });

    try {
      const config = configService.get();
      if (!config.ai.apiKey) throw new Error('尚未配置 AI API Key，请先在设置中填写');

      // 用户消息落盘
      const userMessage: ChatMessage = { id: id(), role: 'user', content: String(userText || ''), at: now(), display: true };
      workspaceService.appendMessages(agentId, [userMessage]);
      this.emit(sink, agentId, 'message', runId, { message: userMessage });

      // 构建上下文：system + 历史 + 本应用记忆/任务
      // liveMessages 持有本轮完整截图（发给模型），落盘时用 stripImages 去掉 base64，避免对话文件膨胀。
      const conversation = workspaceService.getConversation(agentId);
      // 可选：运行前自动拉起应用并聚焦
      if ((agent as any).autoLaunch && (agent as any).launchPath) {
        const launched = await desktopService.launchApp((agent as any).launchPath);
        this.emit(sink, agentId, 'tool_result', runId, { name: 'desktop_launch_app', result: { content: launched.detail, error: !launched.ok } });
        await sleep(800);
      }
      const focus = await desktopService.focusAgent(agent);
      if (!focus.ok) {
        this.emit(sink, agentId, 'tool_result', runId, { name: 'desktop_focus', result: { content: focus.detail, error: true } });
      }

      const summary = conversation.summary;
      const liveMessages: ChatMessage[] = trimMessageGroups(conversation.messages, 100);
      const context = this.buildContext(agent, summary, liveMessages, config.ai.vision);

      const toolDefinitions = buildTools();
      const tools = toolDefinitions.map((t) => ({
        type: 'function' as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      const toolMap = new Map(toolDefinitions.map((t) => [t.name, t]));

      let lastSignature = '';
      let lastFrame: import('../tools').FrameMeta = { originX: 0, originY: 0, scale: 1, scope: 'screen' };
      const ctx: ToolContext = {
        agentId,
        agent,
        allowInput: config.allowInput,
        get lastSignature() { return lastSignature; },
        setLastSignature(value: string) { lastSignature = value; },
        get lastFrame() { return lastFrame; },
        setLastFrame(value) { lastFrame = value; },
        emit: (type, data) => this.emit(sink, agentId, type as AgentEvent['type'], runId, data),
        aborted: () => state.aborted,
      };

      const maxIterations = Math.max(1, Math.min(200, Number(config.ai.maxIterations) || 40));
      for (let iteration = 0; iteration < maxIterations; iteration++) {
        if (state.aborted) throw new Error('用户已停止本次运行');

        const response = await this.complete(context, tools, config.ai, controller.signal);
        const choice = response.choices?.[0];
        if (!choice) throw new Error('AI 返回空响应');

        const assistantMessage: ChatMessage = {
          id: id(),
          role: 'assistant',
          content: choice.message?.content || '',
          tool_calls: choice.message?.tool_calls,
          at: now(),
          display: true,
          meta: { iteration, finishReason: choice.finish_reason },
        };
        liveMessages.push(assistantMessage);
        this.persistMessage(agentId, assistantMessage);
        this.emit(sink, agentId, 'message', runId, { message: assistantMessage });

        // 只要模型给了 tool_calls 就必须完整执行并回传 tool 结果；
        // 部分 OpenAI 兼容供应商返回 function call 时 finish_reason 也是 'stop'。
        const toolCalls = assistantMessage.tool_calls || [];
        if (!toolCalls.length) {
          this.emit(sink, agentId, 'run_end', runId, { ok: true, iterations: iteration + 1 });
          return { ok: true, runId };
        }

        // 顺序执行工具调用（GUI 操作必须串行）
        for (const call of toolCalls) {
          if (state.aborted) throw new Error('用户已停止本次运行');
          const tool = toolMap.get(call.function.name);
          if (!tool) {
            const result: ToolResult = { content: `未知工具：${call.function.name}`, error: true };
            this.appendToolResult(agentId, liveMessages, call.id, call.function.name, result, config.ai.vision);
            this.emit(sink, agentId, 'tool_result', runId, { name: call.function.name, result });
            continue;
          }
          let args: any = {};
          try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
          let result: ToolResult;
          try {
            result = await tool.execute(args, ctx);
          } catch (err: any) {
            result = { content: `工具执行失败：${err?.message || String(err)}`, error: true };
          }
          this.appendToolResult(agentId, liveMessages, call.id, call.function.name, result, config.ai.vision);
          this.emit(sink, agentId, 'tool_result', runId, { name: call.function.name, result });
        }

        // 下一轮 tool-calling 上下文需要把工具结果（含截图）带上
        context.length = 0;
        context.push(...this.buildContext(agent, summary, trimMessageGroups(liveMessages, 100), config.ai.vision));
      }

      throw new Error(`达到最大迭代次数（${maxIterations}），本次运行已停止`);
    } catch (err: any) {
      const message = String(err?.message || err).slice(0, 500);
      if (state.aborted) {
        // 用户主动停止：不写入「运行失败」消息，并把进行中的任务标记为已取消
        for (const task of workspaceService.getTasks(agentId).tasks) {
          if (task.status === 'running') {
            workspaceService.updateTask(agentId, task.id, { status: 'cancelled', result: '用户停止运行' });
          }
        }
        this.emit(sink, agentId, 'run_end', runId, { ok: false, cancelled: true });
        return { ok: false, error: '用户已停止', runId };
      }
      const errorMessage: ChatMessage = {
        id: id(), role: 'assistant', content: `运行失败：${message}`, at: now(), display: true,
      };
      workspaceService.appendMessages(agentId, [errorMessage]);
      this.emit(sink, agentId, 'error', runId, { message });
      this.emit(sink, agentId, 'run_end', runId, { ok: false, error: message });
      return { ok: false, error: message, runId };
    } finally {
      this.runs.delete(agentId);
    }
  }

  /** 落盘时把图片替换成占位符，避免 base64 撑爆对话文件 */
  private stripImages(content: string | MessagePart[]): string | MessagePart[] {
    if (typeof content === 'string') return content;
    return content.map((part) =>
      part.type === 'image_url'
        ? { type: 'text', text: '[image]' }
        : part,
    );
  }

  private persistMessage(agentId: string, message: ChatMessage): void {
    const persisted: ChatMessage = { ...message, content: this.stripImages(message.content) };
    workspaceService.appendMessages(agentId, [persisted]);
  }

  private appendToolResult(agentId: string, liveMessages: ChatMessage[], toolCallId: string, name: string, result: ToolResult, vision: boolean): void {
    const content: string | MessagePart[] = vision && result.images?.length
      ? [
          { type: 'text', text: result.content },
          ...result.images.map((image) => ({ type: 'image_url' as const, image_url: { url: image, detail: 'auto' as const } })),
        ]
      : result.content;
    const message: ChatMessage = {
      id: id(), role: 'tool', tool_call_id: toolCallId, name, content, at: now(), display: false,
    };
    liveMessages.push(message);
    this.persistMessage(agentId, message);
  }

  private buildContext(agent: AppAgent, summary: string | undefined, history: ChatMessage[], vision: boolean): any[] {
    const memory = workspaceService.memoryDigest(agent.id);
    const tasks = workspaceService.getTasks(agent.id).tasks.filter((t) => t.status === 'running' || t.status === 'pending').slice(0, 12);
    const system = [
      SYSTEM_PROMPT,
      '',
      '=== 当前应用 Agent ===',
      workspaceService.describeAgent(agent),
      '',
      '=== 该应用已保存的记忆 ===',
      memory || '（暂无）',
      '',
      '=== 该应用进行中的任务 ===',
      tasks.length ? tasks.map((t) => `[${t.status}] ${t.id.slice(0, 8)} ${t.title}: ${t.goal}`).join('\n') : '（暂无）',
      '',
      summary ? `=== 历史摘要 ===\n${summary}` : '',
      '',
      vision ? '你可以看到工具返回的截图，请结合截图判断。' : '当前未启用视觉输入，截图只返回文字描述。',
    ].filter(Boolean).join('\n');

    const messages: any[] = [{ role: 'system', content: system }];
    for (const message of history) {
      const item: Record<string, unknown> = { role: message.role, content: message.content };
      if (message.tool_calls) item.tool_calls = message.tool_calls;
      if (message.tool_call_id) item.tool_call_id = message.tool_call_id;
      if (message.name) item.name = message.name;
      messages.push(item);
    }
    return messages;
  }

  private async complete(messages: any[], tools: any[], ai: ReturnType<typeof configService.get>['ai'], signal: AbortSignal): Promise<any> {
    const url = `${String(ai.baseUrl).replace(/\/$/, '')}/chat/completions`;
    const payload: Record<string, unknown> = {
      model: ai.model,
      messages,
      tools,
      tool_choice: 'auto',
      temperature: Number(ai.temperature) || 0,
      max_tokens: Number(ai.maxTokens) || 4096,
    };
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ai.apiKey}`,
    };
    if (ai.apiKeyHeader) headers[ai.apiKeyHeader] = ai.apiKey;
    const response = await axios.post(url, payload, {
      headers,
      timeout: 120000,
      signal,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) {
      const detail = String(response.data?.error?.message || '').slice(0, 300) || '供应商未返回错误详情';
      throw new Error(`AI API ${response.status}: ${detail}`);
    }
    return response.data;
  }
}

export const aiService = new AIService();
