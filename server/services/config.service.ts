/** 服务端配置：AI 模型参数与桌面控制开关，落盘 ~/.visagent/config.json */
import * as path from 'path';
import { getDataDir, readJson, writeJson } from '../utils/data-dir';
import type { AIConfig, ServerConfig } from '../types';

interface ConfigFile extends ServerConfig {
  updatedAt: number;
}

const DEFAULT_AI: AIConfig = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.2,
  maxTokens: 4096,
  maxIterations: 40,
  vision: true,
  updatedAt: 0,
};

export class ConfigService {
  private readonly file = path.join(getDataDir(), 'config.json');

  get(): ServerConfig {
    const file = readJson<Partial<ConfigFile>>(this.file, {});
    return {
      ai: { ...DEFAULT_AI, ...(file.ai || {}) },
      allowInput: file.allowInput !== false,
      maxImageEdge: Number(file.maxImageEdge) || 1600,
    };
  }

  /** 更新配置；apiKey undefined 保持原值，'********' 掩码忽略，null / '' 清空 */
  update(patch: Partial<ServerConfig>): ServerConfig {
    const current = this.get();
    const aiPatch = { ...(patch.ai || {}) } as Partial<AIConfig>;
    if ((aiPatch.apiKey as any) === '********') delete aiPatch.apiKey;
    if ((aiPatch.apiKey as any) === null) aiPatch.apiKey = '';
    const next: ConfigFile = {
      ai: {
        ...current.ai,
        ...aiPatch,
        updatedAt: Date.now(),
      },
      allowInput: patch.allowInput !== undefined ? Boolean(patch.allowInput) : current.allowInput,
      maxImageEdge: Number(patch.maxImageEdge) || current.maxImageEdge,
      updatedAt: Date.now(),
    };
    writeJson(this.file, next);
    return next;
  }

  /** 给 UI 展示，隐藏 apiKey 明文 */
  publicConfig(): Record<string, unknown> {
    const cfg = this.get();
    return {
      ...cfg,
      ai: { ...cfg.ai, apiKey: cfg.ai.apiKey ? '********' : '' },
    };
  }
}

export const configService = new ConfigService();
