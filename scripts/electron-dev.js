#!/usr/bin/env node
'use strict';
/** 启动 Vite + 后端（pnpm dev），检测地址后启动 Electron 客户端。 */
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');

const projectRoot = path.resolve(__dirname, '..');
const isWindows = os.platform() === 'win32';
const preferredPort = process.env.VITE_PORT || '5173';
let devProcess = null;
let electronProcess = null;
let viteUrl = '';
let started = false;
let fallbackTimer = null;

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

function handleOutput(text) {
  const clean = stripAnsi(text);
  const match = clean.match(/Local:\s+https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/i);
  if (match && !started) {
    viteUrl = `http://localhost:${match[1]}`;
    console.log(`[VisAgent] Vite ready at ${viteUrl}`);
    started = true;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    setTimeout(startElectron, 1200);
  }
}

function startElectron() {
  if (electronProcess || !viteUrl) return;
  const electronBin = require('electron');
  electronProcess = spawn(electronBin, [path.join(projectRoot, 'electron', 'main.js'), `--dev-url=${viteUrl}`], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      ELECTRON_DEV: '1',
    },
  });
  electronProcess.on('close', (code) => {
    killTree(devProcess);
    process.exit(code ?? 0);
  });
  electronProcess.on('error', (err) => {
    console.error('[VisAgent] Electron failed to start:', err);
    killTree(devProcess);
    process.exit(1);
  });
}

function killTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (isWindows) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch { proc.kill('SIGTERM'); }
    }
  } catch { /* ignore */ }
}

console.log('[VisAgent] starting dev server (pnpm dev)...');
devProcess = spawn(isWindows ? 'pnpm.cmd' : 'pnpm', ['dev'], {
  cwd: projectRoot,
  env: { ...process.env, VITE_PORT: preferredPort },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: !isWindows, // 独立进程组，退出时一次清理 pnpm/concurrently/vite/tsx 全部子进程
});
devProcess.stdout.on('data', handleOutput);
devProcess.stderr.on('data', handleOutput);
devProcess.on('close', (code) => {
  killTree(electronProcess);
  process.exit(code ?? 0);
});

fallbackTimer = setTimeout(() => {
  if (started) return;
  started = true;
  viteUrl = `http://localhost:${preferredPort}`;
  console.warn(`[VisAgent] Vite URL not detected; falling back to ${viteUrl}`);
  startElectron();
}, 30000);

function cleanup() {
  if (fallbackTimer) clearTimeout(fallbackTimer);
  killTree(electronProcess);
  killTree(devProcess);
  process.exit(0);
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
