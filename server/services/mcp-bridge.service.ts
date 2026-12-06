/**
 * MCP 会话桥接服务：外部 AI 编辑器只操作用户显式添加的那一个应用 Agent。
 *
 * - 绑定状态只在内存中；MCP 工具不接受 agentId，无法触达其它 Agent。
 * - 数据目录下的 mcp-session.json 只保存回环 HTTP 地址，不含 Agent id 或凭据。
 * - GUI 工具复用内置 Agent 的同一份执行器，保证截图坐标换算/权限开关一致。
 */
import * as fs from 'fs';
import * as path from 'path';
import { ensureDir, getDataDir, writeJson } from '../utils/data-dir';
import { agentRegistry } from './agent-registry';
import { workspaceService } from './workspace.service';
import { configService } from './config.service';
import { aiService } from './ai.service';
import { appResolver } from './app-resolver.service';
import { buildTools, type FrameMeta, type ToolContext, type ToolResult } from '../tools';
import { MCP_GUI_TOOL_NAMES } from '../mcp-tools';

const DISCOVERY_FILE = 'mcp-session.json';
const VALID_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'cancelled']);

export interface BoundAgentInfo {
  agentId: string;
  name: string;
  category?: string;
  description?: string;
  focus?: { target: string; match?: string };
  launchPath?: string;
  boundAt: number;
  running: boolean;
}

export interface McpToolResult {
  content: string;
  images?: string[];
  data?: Record<string, unknown>;
  error?: boolean;
}

function text(content: string, error = false): McpToolResult {
  return { content, error };
}

export class McpBridgeService {
  private boundAgentId: string | null = null;
  private baseUrl = `http://127.0.0.1:${Number(process.env.VISAGENT_PORT || 8787)}`;
  private lastSignature = '';
  private lastFrame: FrameMeta = { originX: 0, originY: 0, scale: 1, scope: 'screen' };

  setBaseUrl(url: string): void {
    this.baseUrl = String(url || '').replace(/\/+$/, '') || this.baseUrl;
  }

  bind(agentId: string): BoundAgentInfo {
    const id = String(agentId || '').trim();
    const agent = agentRegistry.get(id);
    if (!agent) throw new Error('应用 Agent 不存在');
    if (!agent.enabled) throw new Error('应用 Agent 已停用');
    this.boundAgentId = agent.id;
    this.lastSignature = '';
    this.lastFrame = { originX: 0, originY: 0, scale: 1, scope: 'screen' };
    this.writeDiscovery();
    return this.status()!;
  }

  unbind(): boolean {
    const wasBound = this.boundAgentId !== null;
    this.boundAgentId = null;
    this.lastSignature = '';
    this.lastFrame = { originX: 0, originY: 0, scale: 1, scope: 'screen' };
    try {
      fs.unlinkSync(path.join(getDataDir(), DISCOVERY_FILE));
    } catch { /* ignore */ }
    return wasBound;
  }

  status(): BoundAgentInfo | null {
    if (!this.boundAgentId) return null;
    const agent = agentRegistry.get(this.boundAgentId);
    if (!agent) {
      this.boundAgentId = null;
      return null;
    }
    return {
      agentId: agent.id,
      name: agent.name,
      category: agent.category,
      description: agent.description,
      focus: agent.focus,
      launchPath: agent.launchPath,
      boundAt: Date.now(),
      running: aiService.isRunning(agent.id),
    };
  }

  private writeDiscovery(): void {
    try {
      ensureDir(getDataDir());
      const file = path.join(getDataDir(), DISCOVERY_FILE);
      writeJson(file, { baseUrl: this.baseUrl, updatedAt: Date.now() });
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch { /* 服务发现失败时 tools/call 会给出明确提示 */ }
  }

  private requireAgentId(): string {
    if (!this.boundAgentId) {
      throw new Error(
        '没有应用 Agent 被添加到当前对话。请在 VisAgent 中选中应用并点击「添加到 AI 对话」，然后重试。\n' +
        'No VisAgent app is attached to this conversation. Select the app in VisAgent and choose "添加到 AI 对话", then retry.'
      );
    }
    if (!agentRegistry.get(this.boundAgentId)) {
      this.boundAgentId = null;
      throw new Error('已添加的应用 Agent 不再存在，请重新添加到对话');
    }
    return this.boundAgentId;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const agentId = this.requireAgentId();
    const toolName = String(name || '');
    if (MCP_GUI_TOOL_NAMES.has(toolName)) return this.callGuiTool(toolName, args, agentId);

    switch (toolName) {
      case 'agent_info': {
        const info = this.status()!;
        return text(JSON.stringify(info, null, 2));
      }
      case 'agent_tasks_read': {
        const limit = Math.max(1, Math.min(100, Number(args?.limit) || 20));
        const status = args?.status ? String(args.status) : '';
        let tasks = workspaceService.getTasks(agentId).tasks;
        if (status) tasks = tasks.filter((t) => t.status === status);
        tasks = tasks.slice(0, limit);
        const body = tasks.length
          ? tasks.map((t) => [
              `[${t.status}] ${t.id} ${t.title}`,
              `目标: ${t.goal}`,
              t.steps.length ? `步骤:\n${t.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}` : '步骤: （未记录）',
              t.result ? `结果: ${t.result}` : '',
            ].filter(Boolean).join('\n')).join('\n\n')
          : '当前应用还没有任务。';
        return { content: body, data: { tasks } };
      }
      case 'agent_task_create': {
        const title = String(args?.title || '').trim();
        const goal = String(args?.goal || '').trim();
        if (!goal) return text('Invalid arguments: "goal" must be a non-empty string.', true);
        const steps = Array.isArray(args?.steps) ? args.steps.map((s) => String(s)) : [];
        const task = workspaceService.createTask(agentId, { title, goal, steps });
        return { content: `已创建任务 ${task.id}：${task.title}`, data: { task } };
      }
      case 'agent_task_update': {
        const taskId = String(args?.taskId || '');
        if (!taskId) return text('Invalid arguments: "taskId" is required.', true);
        const patch: Record<string, unknown> = {};
        if (args?.status !== undefined) {
          if (!VALID_STATUSES.has(String(args.status))) {
            return text(`Invalid arguments: unsupported status "${String(args.status)}".`, true);
          }
          patch.status = String(args.status);
        }
        if (Array.isArray(args?.steps)) patch.steps = args.steps.map((s) => String(s));
        if (args?.result !== undefined) patch.result = String(args.result);
        if (!Object.keys(patch).length) return text('没有需要更新的字段。', true);
        const task = workspaceService.updateTask(agentId, taskId, patch as any);
        if (!task) return text(`任务 ${taskId} 不存在`, true);
        return { content: `任务 ${task.id} 已更新为 ${task.status}`, data: { task } };
      }
      case 'agent_run_task': {
        const task = String(args?.task || '').trim();
        if (!task) return text('Invalid arguments: "task" must be a non-empty string.', true);
        let finalText = '';
        const result = await aiService.run(agentId, task, (event) => {
          if (event.type !== 'message') return;
          const message = event.data?.message as { role?: string; content?: unknown } | undefined;
          if (message?.role !== 'assistant') return;
          const content = message.content;
          if (typeof content === 'string') finalText = content;
          else if (Array.isArray(content)) {
            finalText = content.map((part: any) => part?.type === 'text' ? String(part.text || '') : '').join('');
          }
        });
        if (!result.ok) {
          return {
            content: `任务执行失败：${result.error || '未知错误'}`,
            ...(result.runId ? { data: { ok: false, runId: result.runId } } : {}),
            error: true,
          };
        }
        return {
          content: finalText || '任务已执行，但 VisAgent 未返回文本总结。',
          data: { ok: true, runId: result.runId, final: finalText },
        };
      }
      case 'agent_stop': {
        const stopped = aiService.stop(agentId);
        return text(stopped
          ? '已请求停止该应用的 AI 操作 / Stop requested for the attached app agent.'
          : '当前没有正在运行的 AI 操作 / No AI operation is currently running.');
      }
      case 'agent_detach': {
        this.unbind();
        return text('已解除应用 Agent 绑定 / App agent detached from this conversation.');
      }
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  }

  private async callGuiTool(name: string, args: Record<string, unknown>, agentId: string): Promise<McpToolResult> {
    const agent = agentRegistry.get(agentId);
    if (!agent) throw new Error('应用 Agent 不存在');
    const definition = buildTools().find((tool) => tool.name === name);
    if (!definition) throw new Error(`Unknown GUI tool: ${name}`);

    const bridge = this;
    const session = await appResolver.ensure(agent, { autoLaunch: true });
    const ctx: ToolContext = {
      agentId,
      agent,
      session,
      allowInput: configService.get().allowInput,
      get lastSignature() { return bridge.lastSignature; },
      setLastSignature(value: string) { bridge.lastSignature = value; },
      get lastFrame() { return bridge.lastFrame; },
      setLastFrame(value: FrameMeta) { bridge.lastFrame = value; },
      emit: () => { /* MCP 调用不向 UI 推事件 */ },
      aborted: () => false,
    };

    let result: ToolResult;
    try {
      result = await definition.execute(args, ctx);
    } catch (err: any) {
      result = { content: `工具执行失败：${err?.message || String(err)}`, error: true };
    }
    return {
      content: result.content,
      ...(result.images?.length ? { images: result.images } : {}),
      ...(result.data ? { data: result.data } : {}),
      ...(result.error ? { error: true } : {}),
    };
  }
}

export const mcpBridgeService = new McpBridgeService();
