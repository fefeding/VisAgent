#!/usr/bin/env node
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.resolve(__dirname, '..');
const dataDir = process.env.VISAGENT_DATA_DIR || path.join(os.homedir(), '.visagent');
const pidFile = path.join(dataDir, 'server.pid');

function readPid() {
  try { return Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return 0; }
}

function stopPid(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  // 等待进程真正退出，避免 restart 因旧 PID 仍存活而静默失败
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { break; }
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(sleep, 0, 0, 100);
  }
  try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
}

function main() {
  const command = process.argv[2] || 'start';
  if (command === '-v' || command === '--version') {
    console.log(require(path.join(root, 'package.json')).version);
    return;
  }
  if (command === 'mcp') {
    // 把参数交给 stdio MCP server：visagent mcp --call <tool> '{"arg":1}'
    process.argv.splice(2, 1);
    require(path.join(root, 'dist/server/mcp-server.js'));
    return;
  }
  if (command === 'stop') {
    const pid = readPid();
    if (!pid) { console.log('VisAgent 服务未运行'); return; }
    stopPid(pid);
    console.log(`已停止 VisAgent (PID ${pid})`);
    return;
  }
  if (command === 'start' || command === 'restart') {
    if (command === 'restart') {
      const pid = readPid();
      if (pid) stopPid(pid);
    }
    const current = readPid();
    if (current) {
      try { process.kill(current, 0); console.log(`VisAgent 已在运行 (PID ${current})`); return; }
      catch { /* stale pid */ }
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const port = Number(process.env.VISAGENT_PORT || 8787);
    const child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, VISAGENT_PORT: String(port) },
    });
    child.unref();
    fs.writeFileSync(pidFile, String(child.pid));
    console.log(`VisAgent 已启动 (PID ${child.pid})，打开 http://127.0.0.1:${port}`);
    return;
  }
  console.log('用法: visagent start|stop|restart|mcp|-v');
}

main();
