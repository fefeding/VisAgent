/**
 * 每个应用 Agent 的独立工作区：对话、任务队列、记忆分别落盘，命名空间按 agent id 哈希。
 * 任何一个 Agent 的上下文变化都不会污染其它应用，重启后可继续。
 */
import * as crypto from 'crypto';
import * as path from 'path';
import { ensureDir, getDataDir, readJson, writeJson } from '../utils/data-dir';
import type {
  AgentConversationFile, AgentMemoryFile, AgentTask, AgentTasksFile,
  AppAgent, ChatMessage, FactMemory, TaskStatus, WorkflowMemory,
} from '../types';

function agentHash(agentId: string): string {
  return crypto.createHash('sha256').update(agentId).digest('hex').slice(0, 20);
}

function normalizeGoal(goal: string): string {
  return String(goal || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export class WorkspaceService {
  private readonly root = path.join(getDataDir(), 'agents');

  constructor() {
    ensureDir(this.root);
  }

  private dir(agentId: string): string {
    const dir = path.join(this.root, agentHash(agentId));
    ensureDir(dir);
    return dir;
  }

  private conversationFile(agentId: string): string {
    return path.join(this.dir(agentId), 'conversation.json');
  }

  private tasksFile(agentId: string): string {
    return path.join(this.dir(agentId), 'tasks.json');
  }

  private memoryFile(agentId: string): string {
    return path.join(this.dir(agentId), 'memory.json');
  }

  // ---- 对话 ----

  getConversation(agentId: string): AgentConversationFile {
    const file = readJson<AgentConversationFile>(this.conversationFile(agentId), {
      version: 1, agentId, messages: [], updatedAt: 0,
    });
    if (!Array.isArray(file.messages)) file.messages = [];
    return file;
  }

  saveConversation(agentId: string, messages: ChatMessage[], summary?: string): void {
    writeJson(this.conversationFile(agentId), {
      version: 1,
      agentId,
      messages,
      summary,
      updatedAt: Date.now(),
    } satisfies AgentConversationFile);
  }

  appendMessages(agentId: string, messages: ChatMessage[], summary?: string): void {
    const current = this.getConversation(agentId);
    this.saveConversation(agentId, [...current.messages, ...messages], summary ?? current.summary);
  }

  clearConversation(agentId: string): void {
    this.saveConversation(agentId, []);
  }

  /** 限制发给 LLM 的历史长度，避免无限增长 */
  contextMessages(agentId: string, max = 120): ChatMessage[] {
    const { messages } = this.getConversation(agentId);
    return messages.slice(-max);
  }

  // ---- 任务 ----

  getTasks(agentId: string): AgentTasksFile {
    const file = readJson<AgentTasksFile>(this.tasksFile(agentId), {
      version: 1, agentId, tasks: [], updatedAt: 0,
    });
    if (!Array.isArray(file.tasks)) file.tasks = [];
    return file;
  }

  saveTasks(agentId: string, tasks: AgentTask[]): void {
    writeJson(this.tasksFile(agentId), { version: 1, agentId, tasks, updatedAt: Date.now() } satisfies AgentTasksFile);
  }

  createTask(agentId: string, input: { title: string; goal: string; steps?: string[]; sourceMessageId?: string }): AgentTask {
    const now = Date.now();
    const task: AgentTask = {
      id: crypto.randomUUID(),
      agentId,
      title: input.title || input.goal.slice(0, 40),
      goal: input.goal,
      status: 'pending',
      steps: input.steps || [],
      sourceMessageId: input.sourceMessageId,
      createdAt: now,
      updatedAt: now,
    };
    const tasks = this.getTasks(agentId).tasks;
    tasks.unshift(task);
    this.saveTasks(agentId, tasks.slice(0, 200));
    return task;
  }

  updateTask(agentId: string, taskId: string, patch: Partial<Pick<AgentTask, 'title' | 'goal' | 'status' | 'steps' | 'result' | 'finishedAt'>>): AgentTask | null {
    const tasks = this.getTasks(agentId).tasks;
    const index = tasks.findIndex((t) => t.id === taskId);
    if (index < 0) return null;
    const next: AgentTask = {
      ...tasks[index], ...patch,
      status: (patch.status || tasks[index].status) as TaskStatus,
      updatedAt: Date.now(),
    };
    if (next.status === 'done' || next.status === 'failed' || next.status === 'cancelled') {
      next.finishedAt = patch.finishedAt ?? Date.now();
    }
    tasks[index] = next;
    this.saveTasks(agentId, tasks);
    return next;
  }

  deleteTask(agentId: string, taskId: string): boolean {
    const tasks = this.getTasks(agentId).tasks;
    const next = tasks.filter((t) => t.id !== taskId);
    if (next.length === tasks.length) return false;
    this.saveTasks(agentId, next);
    return true;
  }

  /** 防止异常退出后任务永远停在 running */
  markStaleTasksFailed(agentId: string): void {
    const tasks = this.getTasks(agentId).tasks;
    let changed = false;
    for (const task of tasks) {
      if (task.status === 'running') {
        task.status = 'failed';
        task.result = '服务重启导致任务中断';
        task.finishedAt = Date.now();
        task.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.saveTasks(agentId, tasks);
  }

  // ---- 记忆 ----

  getMemory(agentId: string): AgentMemoryFile {
    const file = readJson<AgentMemoryFile>(this.memoryFile(agentId), {
      version: 1, agentId, workflows: [], facts: [],
    });
    if (!Array.isArray(file.workflows)) file.workflows = [];
    if (!Array.isArray(file.facts)) file.facts = [];
    return file;
  }

  saveMemory(agentId: string, memory: AgentMemoryFile): void {
    writeJson(this.memoryFile(agentId), memory);
  }

  rememberWorkflow(agentId: string, input: { goal: string; steps: string[]; hints?: string[] }): WorkflowMemory {
    const memory = this.getMemory(agentId);
    const goal = String(input.goal || '').trim();
    const normalized = normalizeGoal(goal);
    const steps = (input.steps || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 60);
    const hints = (input.hints || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 30);
    const existing = memory.workflows.find((w) => normalizeGoal(w.goal) === normalized);
    const now = Date.now();
    if (existing) {
      existing.goal = goal;
      existing.steps = steps;
      existing.hints = hints;
      existing.saveCount += 1;
      existing.updatedAt = now;
      this.saveMemory(agentId, memory);
      return existing;
    }
    const entry: WorkflowMemory = {
      id: crypto.randomUUID(),
      goal, steps, hints,
      createdAt: now, updatedAt: now, saveCount: 1, useCount: 0,
    };
    memory.workflows.unshift(entry);
    this.saveMemory(agentId, memory);
    return entry;
  }

  markWorkflowUsed(agentId: string, workflowId: string): void {
    const memory = this.getMemory(agentId);
    const entry = memory.workflows.find((w) => w.id === workflowId);
    if (!entry) return;
    entry.useCount += 1;
    entry.updatedAt = Date.now();
    this.saveMemory(agentId, memory);
  }

  forgetWorkflow(agentId: string, workflowId: string): boolean {
    const memory = this.getMemory(agentId);
    const next = memory.workflows.filter((w) => w.id !== workflowId);
    if (next.length === memory.workflows.length) return false;
    memory.workflows = next;
    this.saveMemory(agentId, memory);
    return true;
  }

  rememberFact(agentId: string, input: { content: string; category?: string; importance?: number }): FactMemory {
    const memory = this.getMemory(agentId);
    const content = String(input.content || '').trim();
    const existing = memory.facts.find((f) => normalizeGoal(f.content) === normalizeGoal(content));
    const now = Date.now();
    if (existing) {
      existing.content = content;
      existing.category = input.category || existing.category;
      existing.importance = input.importance ?? existing.importance;
      existing.updatedAt = now;
      this.saveMemory(agentId, memory);
      return existing;
    }
    const fact: FactMemory = {
      id: crypto.randomUUID(),
      content,
      category: input.category || 'general',
      importance: Math.max(1, Math.min(5, Number(input.importance) || 3)),
      createdAt: now, updatedAt: now,
    };
    memory.facts.unshift(fact);
    this.saveMemory(agentId, memory);
    return fact;
  }

  forgetFact(agentId: string, factId: string): boolean {
    const memory = this.getMemory(agentId);
    const next = memory.facts.filter((f) => f.id !== factId);
    if (next.length === memory.facts.length) return false;
    memory.facts = next;
    this.saveMemory(agentId, memory);
    return true;
  }

  /** 供 system prompt 使用的记忆摘要，限制长度 */
  memoryDigest(agentId: string, limit = 4000): string {
    const memory = this.getMemory(agentId);
    const lines: string[] = [];
    for (const w of memory.workflows.slice(0, 12)) {
      lines.push(`[流程] ${w.goal}\n  步骤: ${w.steps.join(' → ')}${w.hints?.length ? `\n  提示: ${w.hints.join('; ')}` : ''}`);
    }
    for (const f of memory.facts.slice(0, 20)) {
      lines.push(`[事实/${f.category || 'general'}] ${f.content}`);
    }
    const text = lines.join('\n');
    return text.length > limit ? text.slice(0, limit) + '\n…(已截断)' : text;
  }

  /** 删除整个工作区（删除 Agent 时调用） */
  removeAgent(agentId: string): void {
    try {
      const fs = require('fs');
      fs.rmSync(this.dir(agentId), { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  /** 为某个 Agent 生成一份聚焦提示词，帮助 AI 快速进入状态 */
  describeAgent(agent?: AppAgent): string {
    if (!agent) return '当前没有绑定具体应用。';
    return [
      `应用: ${agent.name}`,
      agent.category ? `分类: ${agent.category}` : '',
      agent.description ? `说明: ${agent.description}` : '',
      agent.focus?.target ? `前台聚焦目标: ${agent.focus.target}` : '未配置自动聚焦，请先确认目标应用处于前台。',
    ].filter(Boolean).join('\n');
  }
}

export const workspaceService = new WorkspaceService();
