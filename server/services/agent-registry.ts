/** 应用 Agent 注册表：一个软件 = 一个 Agent，配置落盘 ~/.visagent/agents.json */
import * as crypto from 'crypto';
import * as path from 'path';
import { getDataDir, readJson, writeJson } from '../utils/data-dir';
import type { AppAgent } from '../types';

interface RegistryFile {
  version: 1;
  agents: AppAgent[];
  updatedAt: number;
}

export class AgentRegistry {
  private readonly file = path.join(getDataDir(), 'agents.json');

  private read(): RegistryFile {
    return readJson<RegistryFile>(this.file, { version: 1, agents: [], updatedAt: 0 });
  }

  private write(agents: AppAgent[]): void {
    writeJson(this.file, { version: 1, agents, updatedAt: Date.now() } satisfies RegistryFile);
  }

  list(): AppAgent[] {
    return this.read().agents;
  }

  get(id: string): AppAgent | undefined {
    return this.list().find((a) => a.id === id);
  }

  create(input: Partial<AppAgent> & { name: string }): AppAgent {
    const now = Date.now();
    const agent: AppAgent = {
      id: crypto.randomUUID(),
      name: String(input.name).trim(),
      category: input.category || '',
      description: input.description || '',
      color: input.color || '#6c8cff',
      emoji: input.emoji || '🖥️',
      focus: input.focus,
      captureWindowTitles: Array.isArray(input.captureWindowTitles)
        ? input.captureWindowTitles.map((s) => String(s)).filter(Boolean).slice(0, 20)
        : undefined,
      launchPath: input.launchPath ? String(input.launchPath).trim() : undefined,
      autoLaunch: Boolean(input.autoLaunch),
      enabled: input.enabled !== false,
      createdAt: now,
      updatedAt: now,
    };
    const agents = this.list();
    agents.unshift(agent);
    this.write(agents);
    return agent;
  }

  update(id: string, patch: Partial<AppAgent>): AppAgent | null {
    const agents = this.list();
    const index = agents.findIndex((a) => a.id === id);
    if (index < 0) return null;
    const next: AppAgent = {
      ...agents[index],
      ...patch,
      id: agents[index].id,
      createdAt: agents[index].createdAt,
      updatedAt: Date.now(),
    };
    agents[index] = next;
    this.write(agents);
    return next;
  }

  remove(id: string): boolean {
    const agents = this.list();
    const next = agents.filter((a) => a.id !== id);
    if (next.length === agents.length) return false;
    this.write(next);
    return true;
  }
}

export const agentRegistry = new AgentRegistry();
