import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CHAT_COMMANDS,
  detectChatCapability,
  isAiChatExtension,
  isOfficialVsCode,
  type ChatContextCapability,
} from './chat-capability';
import { isChinese, t } from './i18n';

const CHAT_VIEW_COMMANDS = [
  'workbench.view.chat',
  'workbench.panel.chat.view.copilot',
  'workbench.panel.chat.view.github.copilot-chat',
];

function vsCodeAtLeast(major: number, minor: number): boolean {
  const [currentMajor, currentMinor] = vscode.version.split('.').map(Number);
  return currentMajor > major || (currentMajor === major && currentMinor >= minor);
}

function hostName(): string {
  const env = vscode.env as any;
  return `${env?.appName || ''} ${env?.appHost || ''}`;
}

async function detect(): Promise<ChatContextCapability> {
  const commands = await vscode.commands.getCommands(true);
  const activeExtensions = vscode.extensions.all
    .filter((extension) => extension.isActive && isAiChatExtension(extension.id))
    .map((extension) => extension.id.toLowerCase());
  return detectChatCapability({ commands, host: hostName(), activeExtensions });
}

/** 先显示聊天视图再预填，避免 Copilot 等宿主首次 chat.open 静默失败。 */
async function openWorkbenchChat(text: string, attachFiles?: vscode.Uri[]): Promise<void> {
  const commands = await vscode.commands.getCommands(true);
  const errors: unknown[] = [];
  for (const id of CHAT_VIEW_COMMANDS) {
    if (!commands.includes(id)) continue;
    try {
      await vscode.commands.executeCommand(id);
      break;
    } catch (e) {
      errors.push(e);
    }
  }
  try {
    await vscode.commands.executeCommand(CHAT_COMMANDS.workbenchChat, {
      query: text,
      isPartialQuery: true,
      ...(attachFiles?.length ? { attachFiles } : {}),
    });
    return;
  } catch (e) {
    errors.push(e);
  }
  try {
    await vscode.commands.executeCommand('workbench.action.quickChat', { query: text });
    return;
  } catch (e) {
    errors.push(e);
  }
  throw new Error(errors.map((e) => (e as Error)?.message || String(e)).join('; ') || 'workbench chat open failed');
}

function referenceFile(agentName: string, content: string): vscode.Uri {
  const safeName = agentName.replace(/[^\p{L}\p{N}._@-]+/gu, '_').slice(0, 80) || 'VisAgent';
  const dir = path.join(os.tmpdir(), 'visagent-chat');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeName}.md`);
  fs.writeFileSync(file, content, 'utf8');
  return vscode.Uri.file(file);
}

/** 把带临时 MCP 入口的引用文本放进当前 AI 编辑器对话框，不自动发送。 */
export async function attachToChat(agentName: string, prompt: string): Promise<string> {
  const capability = await detect();
  if (!capability.adapter) {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(
      t('VisAgent 上下文已复制，请粘贴到 AI 对话框后再提问。', 'VisAgent context copied. Paste it into your AI chat before asking.')
    );
    return 'clipboard';
  }

  switch (capability.adapter) {
    case 'codebuddy':
      await vscode.commands.executeCommand(CHAT_COMMANDS.codebuddy, {
        contextsInfo: [{
          type: 'context',
          mentionType: 'terminal',
          label: agentName,
          value: '',
          displayText: agentName,
          title: prompt,
          terminalSelection: prompt,
          terminalName: agentName,
          terminalCommand: '',
          terminalCwd: '',
          terminalLineCount: prompt.split('\n').length,
          terminalTruncated: false,
        }],
        options: { autoSend: false },
      });
      return capability.adapter;

    case 'trae':
      await vscode.commands.executeCommand(CHAT_COMMANDS.trae, {
        addToChat: true,
        keepOpen: true,
        terminalPayload: {
          terminalId: `visagent:${agentName}`,
          command: '',
          output: prompt,
          selection: prompt,
          selectionLines: prompt.split('\n'),
          range: {
            start: { x: 0, y: 0 },
            end: { x: 0, y: prompt.split('\n').length - 1 },
          },
        },
      });
      return capability.adapter;

    case 'workbench-chat': {
      if (isOfficialVsCode(capability.host) && vsCodeAtLeast(1, 105)) {
        const file = referenceFile(agentName, prompt);
        await openWorkbenchChat(' ', [file]);
      } else {
        await openWorkbenchChat(prompt);
      }
      return capability.adapter;
    }

    case 'clipboard-focus':
      if (!capability.focusCommand) {
        await openWorkbenchChat(prompt);
        return capability.adapter;
      }
      await vscode.env.clipboard.writeText(prompt);
      await vscode.commands.executeCommand(capability.focusCommand);
      await vscode.commands.executeCommand(CHAT_COMMANDS.paste);
      return capability.adapter;

    case 'clipboard':
      try {
        await openWorkbenchChat(prompt);
      } catch {
        await vscode.env.clipboard.writeText(prompt);
        vscode.window.showInformationMessage(
          t('VisAgent 上下文已复制，请粘贴到 AI 对话框后再提问。', 'VisAgent context copied. Paste it into your AI chat before asking.')
        );
      }
      return capability.adapter;
  }
}
