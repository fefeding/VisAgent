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

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : '';
}

async function printMcpConfig(argv) {
  const selector = argValue(argv, '--agent');
  if (!selector) throw new Error('请指定 --agent <应用 Agent id 或名称>');
  const port = Number(process.env.VISAGENT_PORT || 8787);
  const base = `http://127.0.0.1:${port}`;
  const mcpPath = path.join(root, 'dist/server/mcp-server.js');
  if (!fs.existsSync(mcpPath)) throw new Error('缺少 dist/server/mcp-server.js，请先运行 pnpm build');

  const agentsRes = await fetch(`${base}/api/agents`);
  if (!agentsRes.ok) throw new Error(`无法连接 VisAgent 服务（${base}），请先运行 visagent start`);
  const agentsData = await agentsRes.json();
  const agents = agentsData.agents || [];
  const target = agents.find((a) => a.id === selector || a.name === selector)
    || agents.find((a) => a.name && a.name.includes(selector));
  if (!target) throw new Error(`未找到应用 Agent：${selector}`);

  const bindRes = await fetch(`${base}/api/mcp/bind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: target.id }),
  });
  const bound = await bindRes.json();
  if (!bound.ok) throw new Error(bound.error || '绑定应用 Agent 失败');

  const { MCP_TOOL_DEFINITIONS } = require(path.join(root, 'dist/server/mcp-tools.js'));
  const tools = MCP_TOOL_DEFINITIONS.map((tool) => tool.name);
  const env = {
    VISAGENT_DATA_DIR: dataDir,
    VISAGENT_PORT: String(port),
  };
  const quote = (value) => JSON.stringify(value);
  const envPrefix = Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(' ') + ' ';
  const sampleArgs = quote(JSON.stringify({ task: '在这里填写任务描述' }));
  const bridgeCall = [
    envPrefix,
    quote(process.execPath),
    quote(mcpPath),
    '--call',
    'agent_run_task',
    sampleArgs,
  ].join(' ');
  const mcpLink = JSON.stringify({
    type: 'stdio',
    command: process.execPath,
    args: [mcpPath],
    env,
  });

  console.log([
    `[channel] agent=${target.id} name=${target.name}${target.category ? ` type=${target.category}` : ''}`,
    `[mcp] ${mcpLink}`,
    `[bridge] ${bridgeCall}`,
    `[tools] ${tools.join(' ')}`,
    '[valid] 仅在当前应用 Agent 绑定期间有效。该输出只是随对话携带的临时 MCP 入口和一次性命令，VisAgent 不会写入或修改任何 MCP 配置文件；服务重启或端口变化后重新运行 mcp-config。',
  ].join('\n'));
}

async function main() {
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
  if (command === 'mcp-config') {
    await printMcpConfig(process.argv.slice(3));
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
  console.log('用法: visagent start|stop|restart|mcp|mcp-config --agent <id|名称>|-v');
}

main().catch((err) => {
  console.error(`[visagent] ${err && err.message ? err.message : String(err)}`);
  process.exitCode = 1;
});
