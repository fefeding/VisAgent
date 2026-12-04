import * as vscode from 'vscode';

export function isChinese(): boolean {
  return String((vscode.env as any).language || '').toLowerCase().startsWith('zh');
}

export function t(zh: string, en: string): string {
  return isChinese() ? zh : en;
}
