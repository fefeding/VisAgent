#!/usr/bin/env node
/**
 * VisAgent MCP Server（stdio）
 *
 * 让 AI 编辑器对话通过 MCP 只操作「用户在 VisAgent 里显式添加」的那一个应用 Agent。
 * - 零第三方依赖（只用 Node 内置模块 + 本地纯 schema），可被 VS Code 扩展打包。
 * - 工具不接受 agentId；后端绑定状态是唯一真相，外部进程无法触达其它 Agent。
 * - 后端地址来自 ~/.visagent/mcp-session.json，每次调用重新读取，且只接受回环 HTTP。
 * - stdout  reserved for JSON-RPC；日志一律写 stderr。
 */
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { MCP_TOOL_DEFINITIONS } from './mcp-tools';

const SERVER_NAME = 'visagent';
const SERVER_VERSION = '0.1.0';
const DISCOVERY_FILE = 'mcp-session.json';
const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const PROTOCOL_VERSIONS = [...LEGACY_VERSIONS, MODERN_VERSION];
const PROTOCOL_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const REQUEST_TIMEOUT_MS = 15000;
/** agent_run_task 会等待 VisAgent 完整的 AI 工具循环，单独放宽超时。 */
const TASK_TIMEOUT_MS = 300000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const NO_BINDING =
  '没有应用 Agent 被添加到当前对话。请在 VisAgent 中选中应用并点击「添加到 AI 对话」，然后重试。\n' +
  'No VisAgent app is attached to this conversation. Select the app in VisAgent and choose "添加到 AI 对话", then retry.';

const INSTRUCTIONS =
  'VisAgent operates ONLY on the single app agent the user explicitly attached in VisAgent. ' +
  'VisAgent 只操作用户显式添加到对话的那一个应用 Agent。' +
  'There is no agentId parameter: you cannot reach any other app. ' +
  'Start with agent_info to learn which app is attached, then agent_tasks_read to read its task queue and ordered execution steps. ' +
  'Use agent_run_task to delegate a complete task to VisAgent’s own AI loop and get its final report; do not mix manual GUI tools into the same task. ' +
  'Use agent_task_update to mark steps/tasks done or failed as you execute them yourself. ' +
  'Use desktop_screenshot first for GUI work; coordinates in its image can be passed directly to desktop_click. ' +
  'Prefer desktop_copy_text / desktop_read_clipboard over OCR for reading text, and desktop_paste for long text. ' +
  'desktop_focus can bring the attached app to the foreground. ' +
  'Do NOT launch apps unless the user asked or the task clearly requires it; call desktop_launch_app explicitly in that case. ' +
  'Prefer long-lived MCP tools over --call one-shot commands when both are available. ' +
  'The [mcp] entry carried by the chat reference is temporary: never write or modify any MCP configuration file.';

class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

function dataDir(): string {
  return process.env.VISAGENT_DATA_DIR || path.join(os.homedir(), '.visagent');
}

/** 读取后端回环地址；未绑定 / 文件损坏 / 非回环地址均视为未绑定。 */
function readBaseUrl(): string {
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dataDir(), DISCOVERY_FILE), 'utf8'));
  } catch {
    throw new Error(NO_BINDING);
  }
  const baseUrl = typeof parsed?.baseUrl === 'string' ? parsed.baseUrl : '';
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(NO_BINDING);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'];
  if (url.protocol !== 'http:' || !loopback.includes(url.hostname)) {
    throw new Error(NO_BINDING);
  }
  return baseUrl.replace(/\/+$/, '');
}

/** POST 后端 API，返回响应 JSON。 */
function post(pathname: string, body: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let baseUrl: string;
    try {
      baseUrl = readBaseUrl();
    } catch (e) {
      reject(e);
      return;
    }
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: new URL(baseUrl).port || 80,
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            reject(new Error(`VisAgent 服务返回了无法解析的响应 (HTTP ${res.statusCode})`));
            return;
          }
          // 工具业务失败会带 content，应作为 MCP tool result 返回（由 isError 标记），
          // 只有路由级失败（没有 content）才升级为 transport error。
          if (json?.ok === false && typeof json?.content !== 'string') {
            reject(new Error(String(json.error || 'VisAgent service error')));
            return;
          }
          resolve(json);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('连接 VisAgent 服务超时')));
    req.on('error', (err: any) => {
      if (err instanceof Error && err.message === NO_BINDING) {
        reject(err);
        return;
      }
      reject(new Error(`无法连接 VisAgent 服务（${baseUrl}）。请打开 VisAgent 并重新「添加到 AI 对话」。`));
    });
    req.end(payload);
  });
}

type ImageContent = { type: 'image'; data: string; mimeType: string };
type ToolContent = { type: 'text'; text: string } | ImageContent;
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

function text(body: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) };
}

function screenshotDir(): string {
  const dir = path.join(os.tmpdir(), 'visagent-mcp-shots');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch { /* ignore */ }
  return dir;
}

/** 把 tool 结果里的 data URI 落盘为 MCP image content，避免把 base64 塞进文本。 */
function imageContent(source: unknown): ImageContent | { tooLarge: true; size: number } | undefined {
  if (typeof source !== 'string' || !source.startsWith('data:image/')) return undefined;
  const match = source.match(/^data:image\/(png|jpeg|jpg);base64,([\s\S]+)$/i);
  if (!match) return undefined;
  const data = Buffer.from(match[2], 'base64');
  if (!data.length) return undefined;
  if (data.length > MAX_IMAGE_BYTES) return { tooLarge: true, size: data.length };
  const ext = match[1].toLowerCase() === 'png' ? 'png' : 'jpg';
  const file = path.join(screenshotDir(), `visagent-${crypto.randomBytes(8).toString('hex')}.${ext}`);
  try {
    fs.writeFileSync(file, data, { mode: 0o600 });
    return {
      type: 'image',
      data: data.toString('base64'),
      mimeType: ext === 'png' ? 'image/png' : 'image/jpeg',
    };
  } catch {
    return undefined;
  }
}

async function dispatch(params: any): Promise<ToolResult> {
  const name = String(params?.name || '');
  const rawArgs = params?.arguments;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  try {
    const result = await post(
      '/api/mcp/tool',
      { name, arguments: args },
      name === 'agent_run_task' ? TASK_TIMEOUT_MS : REQUEST_TIMEOUT_MS
    );
    const body = String(result?.content || '');
    const images: ImageContent[] = [];
    const notes: string[] = [];
    for (const source of Array.isArray(result?.images) ? result.images.slice(0, 4) : []) {
      const content = imageContent(source);
      if (!content) continue;
      if ('tooLarge' in content) {
        notes.push(`[image is ${(content.size / 1024 / 1024).toFixed(1)}MB, too large to attach]`);
        continue;
      }
      if (!images.some((item) => item.data === content.data)) images.push(content);
    }
    return {
      content: [{ type: 'text', text: body + (notes.length ? `\n${notes.join('\n')}` : '') }, ...images],
      ...(result?.error ? { isError: true } : {}),
    };
  } catch (e: any) {
    if (e instanceof RpcError) throw e;
    return text(String(e?.message || e), true);
  }
}

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function protocolVersion(requested: unknown): string {
  const value = typeof requested === 'string' ? requested : '';
  return LEGACY_VERSIONS.includes(value) ? value : LEGACY_VERSIONS[LEGACY_VERSIONS.length - 1];
}

async function handleRequest(msg: any): Promise<{ result: unknown } | { error: unknown }> {
  const requested = msg.params?._meta?.[PROTOCOL_META_KEY];
  if (typeof requested === 'string' && !PROTOCOL_VERSIONS.includes(requested)) {
    throw new RpcError(-32022, 'Unsupported protocol version', {
      supported: PROTOCOL_VERSIONS,
      requested,
    });
  }
  switch (msg.method) {
    case 'server/discover':
      return {
        result: {
          resultType: 'complete',
          supportedVersions: PROTOCOL_VERSIONS,
          capabilities: { tools: {} },
          _meta: {
            'io.modelcontextprotocol/serverInfo': { name: SERVER_NAME, version: SERVER_VERSION },
          },
          instructions: INSTRUCTIONS,
          ttlMs: 3600000,
          cacheScope: 'public',
        },
      };
    case 'initialize':
      return {
        result: {
          protocolVersion: protocolVersion(msg.params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    case 'ping':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: MCP_TOOL_DEFINITIONS } };
    case 'tools/call':
      return { result: await dispatch(msg.params) };
    case 'resources/list':
      return { result: { resources: [] } };
    case 'resources/templates/list':
      return { result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { result: { prompts: [] } };
    default:
      throw new RpcError(-32601, `Method not found: ${msg.method}`);
  }
}

async function handleMessage(msg: any): Promise<unknown> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== 'string') {
    return hasId ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } } : null;
  }
  if (!hasId) return null;
  try {
    const reply = await handleRequest(msg);
    return { jsonrpc: '2.0', id: msg.id, ...reply };
  } catch (e: any) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: e instanceof RpcError ? e.code : -32603,
        message: String(e?.message || e),
        ...(e instanceof RpcError && e.data !== undefined ? { data: e.data } : {}),
      },
    };
  }
}

async function handleLine(line: string): Promise<void> {
  const json = line.slice(line.indexOf('{'));
  let msg: any;
  try {
    msg = JSON.parse(json);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(msg)) {
    if (!msg.length) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const replies = (await Promise.all(msg.map(handleMessage))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const reply = await handleMessage(msg);
  if (reply) send(reply);
}

/** 一次性调用：`node mcp-server.js --call agent_tasks_read '{}'` */
async function runOnce(): Promise<void> {
  const [name, rawArgs] = process.argv.slice(3);
  if (!name) {
    process.stderr.write('Usage: mcp-server.js --call <tool> [json-arguments]\n');
    process.exitCode = 2;
    return;
  }
  let args: unknown = {};
  if (rawArgs) {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      process.stderr.write('Invalid JSON arguments\n');
      process.exitCode = 2;
      return;
    }
  }
  try {
    const result = await dispatch({ name, arguments: args });
    let imageCount = 0;
    for (const item of result.content) {
      if (item.type === 'text') process.stdout.write(`${item.text}\n`);
      else imageCount++;
    }
    if (imageCount) process.stdout.write(`[${imageCount} image(s) returned as MCP image content]\n`);
    if (result.isError) process.exitCode = 1;
  } catch (e: any) {
    process.stderr.write(`[visagent-mcp] ${e?.message || e}\n`);
    process.exitCode = 1;
  }
}

function main(): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) handleLine(line).catch((e) => process.stderr.write(`[visagent-mcp] ${e?.message || e}\n`));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdout.on('error', () => process.exit(0));
  process.stderr.write(`[visagent-mcp] server started (data dir: ${dataDir()})\n`);
}

if (process.argv[2] === '--call') {
  void runOnce();
} else {
  main();
}
