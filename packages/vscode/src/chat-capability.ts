/** AI 对话宿主能力探测：命令能力优先，宿主名只作辅助判断。 */

export type ChatAdapter =
  | 'codebuddy'
  | 'trae'
  | 'workbench-chat'
  | 'clipboard-focus'
  | 'clipboard';

export interface ChatContextCapability {
  available: boolean;
  adapter?: ChatAdapter;
  focusCommand?: string;
  host?: string;
}

export const CHAT_COMMANDS = {
  codebuddy: 'tencentcloud.codingcopilot.codeAction',
  trae: 'workbench.action.chat.icube.open',
  workbenchChat: 'workbench.action.chat.open',
  paste: 'editor.action.clipboardPasteAction',
};

const AI_CHAT_EXTENSION_IDS = [
  'github.copilot-chat',
  'saoudrizwan.claude-dev',
  'continue.continue',
  'rooveterinaryinc.roo-cline',
  'anthropic.claude-code',
  'openai.chatgpt',
];

const AI_CHAT_EXTENSION_HINT =
  /(copilot-chat|coding-copilot|codingcopilot|codebuddy|cline|continue|genie|windsurf|codeium|cursor|trae|kiro|qoder|anthropic|claude|chatgpt)/i;

const FOCUS_ADAPTERS = [
  { id: 'cline', command: 'cline.focusChatInput', matches: (id: string) => id.includes('claude-dev') || id.includes('cline') },
  { id: 'continue', command: 'continue.focusContinueInput', matches: (id: string) => id.startsWith('continue.') },
  { id: 'roo-code', command: 'roo-cline.focusInput', matches: (id: string) => id.includes('roo-cline') || id.includes('roo-code') },
];

const KNOWN_FORK_TOKENS = ['codebuddy', 'codingcopilot', 'trae', 'cursor', 'windsurf', 'codeium', 'zcode', 'kiro', 'qoder'];

export function normalizeHost(host: string | undefined): string {
  return (host || '').toLowerCase();
}

export function isForkHost(host: string | undefined): boolean {
  const value = normalizeHost(host);
  return KNOWN_FORK_TOKENS.some((token) => value.includes(token));
}

export function isOfficialVsCode(host: string | undefined): boolean {
  const value = normalizeHost(host);
  return !isForkHost(value) && (value.includes('visual studio code') || /\bvscode\b/.test(value));
}

export function isAiChatExtension(id: string): boolean {
  const value = id.toLowerCase();
  return AI_CHAT_EXTENSION_IDS.includes(value) || AI_CHAT_EXTENSION_HINT.test(value);
}

export interface CapabilityInput {
  commands: Iterable<string>;
  host?: string;
  activeExtensions?: Iterable<string>;
}

export function detectChatCapability(input: CapabilityInput): ChatContextCapability {
  const commands = new Set(input.commands);
  const host = normalizeHost(input.host);
  const active = [...(input.activeExtensions || [])].map((id) => id.toLowerCase());

  if (commands.has(CHAT_COMMANDS.codebuddy)) return { available: true, adapter: 'codebuddy', host };
  if (commands.has(CHAT_COMMANDS.trae)) return { available: true, adapter: 'trae', host };

  if (isOfficialVsCode(host)) {
    if (active.some((id) => id.includes('copilot-chat')) && commands.has(CHAT_COMMANDS.workbenchChat)) {
      return { available: true, adapter: 'workbench-chat', host };
    }
    for (const plugin of FOCUS_ADAPTERS) {
      if (active.some(plugin.matches) && commands.has(plugin.command) && commands.has(CHAT_COMMANDS.paste)) {
        return { available: true, adapter: 'clipboard-focus', focusCommand: plugin.command, host };
      }
    }
  }

  if (commands.has(CHAT_COMMANDS.workbenchChat)) return { available: true, adapter: 'workbench-chat', host };

  for (const plugin of FOCUS_ADAPTERS) {
    if (commands.has(plugin.command) && commands.has(CHAT_COMMANDS.paste)) {
      return { available: true, adapter: 'clipboard-focus', focusCommand: plugin.command, host };
    }
  }

  if (active.length || isForkHost(host)) return { available: true, adapter: 'clipboard', host };
  return { available: false, host };
}
