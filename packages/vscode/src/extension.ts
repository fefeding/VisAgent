import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attachToChat } from './chat-bridge';
import { isChinese, t } from './i18n';
import { buildChatPrompt, buildChatReference, type AttachedAgentInfo } from './reference';
import { MCP_TOOL_DEFINITIONS } from '../../../server/mcp-tools';

interface AgentItem {
  id: string;
  name: string;
  category?: string;
  description?: string;
  enabled: boolean;
}

let output: vscode.OutputChannel | undefined;

function port(): number {
  return Number(vscode.workspace.getConfiguration('visagent').get<number>('port', 8787)) || 8787;
}

function dataDir(): string {
  const configured = vscode.workspace.getConfiguration('visagent').get<string>('dataDir', '');
  return configured || process.env.VISAGENT_DATA_DIR || path.join(os.homedir(), '.visagent');
}

function baseUrl(): string {
  return `http://127.0.0.1:${port()}`;
}

async function api(pathname: string, body?: unknown): Promise<any> {
  const response = await fetch(`${baseUrl()}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await response.json().catch(() => ({}));
  if (!response.ok || json?.ok === false) {
    throw new Error(String(json?.error || `VisAgent API ${response.status}`));
  }
  return json;
}

async function pickAgent(): Promise<AgentItem | undefined> {
  const result = await api('/api/agents');
  const agents: AgentItem[] = (result.agents || []).filter((agent: AgentItem) => agent.enabled);
  if (!agents.length) {
    vscode.window.showWarningMessage(
      t('VisAgent 中还没有启用的应用 Agent。', 'No enabled app agent found in VisAgent.')
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    agents.map((agent) => ({
      label: agent.name,
      description: [agent.category, agent.description].filter(Boolean).join(' · '),
      agent,
    })),
    { placeHolder: t('选择要添加到 AI 对话的应用 Agent', 'Select the app agent to add to AI chat') }
  );
  return picked?.agent;
}

async function refreshBoundContext(): Promise<void> {
  try {
    const status = await api('/api/mcp/status');
    await vscode.commands.executeCommand('setContext', 'visagent.mcpBound', Boolean(status.agent));
  } catch {
    await vscode.commands.executeCommand('setContext', 'visagent.mcpBound', false);
  }
}

async function addAgentToChat(extensionPath: string): Promise<void> {
  const agent = await pickAgent();
  if (!agent) return;

  const mcpPath = path.join(extensionPath, 'dist', 'mcp.js');
  if (!fs.existsSync(mcpPath)) {
    throw new Error(t(
      '缺少 dist/mcp.js，请先运行 pnpm --dir packages/vscode compile。',
      'dist/mcp.js is missing. Run pnpm --dir packages/vscode compile first.'
    ));
  }

  const bound = await api('/api/mcp/bind', { agentId: agent.id });
  await vscode.commands.executeCommand('setContext', 'visagent.mcpBound', true);
  const attached = bound.agent as AttachedAgentInfo;

  const reference = buildChatReference(attached, {
    command: process.execPath,
    args: [mcpPath],
    env: {
      VISAGENT_DATA_DIR: dataDir(),
      VISAGENT_PORT: String(port()),
    },
    tools: MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
  });
  const prompt = buildChatPrompt(attached, reference, isChinese());
  const adapter = await attachToChat(attached.name, prompt);
  output?.appendLine(`[VisAgent] attached agent=${agent.id} adapter=${adapter}`);
  vscode.window.showInformationMessage(
    t(`已将「${agent.name}」添加到 AI 对话。`, `Added "${agent.name}" to AI chat.`)
  );
}

async function detachAgent(): Promise<void> {
  await api('/api/mcp/unbind', {});
  await vscode.commands.executeCommand('setContext', 'visagent.mcpBound', false);
  vscode.window.showInformationMessage(
    t('已解除 VisAgent 应用绑定。', 'VisAgent app agent detached.')
  );
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('VisAgent');
  context.subscriptions.push(output);

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.text = '$(robot) VisAgent';
  statusBar.tooltip = t('把应用 Agent 添加到 AI 对话', 'Add a VisAgent app agent to AI chat');
  statusBar.command = 'visagent.addAgentToChat';
  statusBar.show();
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand('visagent.addAgentToChat', async () => {
      try {
        await addAgentToChat(context.extensionPath);
      } catch (err: any) {
        const message = String(err?.message || err);
        output?.appendLine(`[VisAgent] attach failed: ${message}`);
        vscode.window.showErrorMessage(
          t('添加到 AI 对话失败：', 'Failed to add to AI chat: ') + message
        );
      }
    }),
    vscode.commands.registerCommand('visagent.detachAgentFromChat', async () => {
      try {
        await detachAgent();
      } catch (err: any) {
        vscode.window.showErrorMessage(String(err?.message || err));
      }
    }),
    vscode.commands.registerCommand('visagent.openDashboard', () => {
      void vscode.env.openExternal(vscode.Uri.parse(baseUrl()));
    })
  );

  void refreshBoundContext();
}

export function deactivate(): void {
  output = undefined;
}
