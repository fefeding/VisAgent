const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitReady(port) {
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (response.ok) return;
    } catch { /* not ready */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('VisAgent server did not start');
}

test('mcp-config prints a temporary MCP reference for another agent', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visagent-mcp-config-test-'));
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: { ...process.env, VISAGENT_DATA_DIR: dataDir, VISAGENT_PORT: String(port), NODE_ENV: 'production' },
    stdio: 'ignore',
  });
  try {
    await waitReady(port);
    await fetch(`http://127.0.0.1:${port}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'MCP Config App', enabled: true }),
    });

    const result = spawnSync(process.execPath, [path.join(root, 'bin/visagent.js'), 'mcp-config', '--agent', 'MCP Config App'], {
      cwd: root,
      env: { ...process.env, VISAGENT_DATA_DIR: dataDir, VISAGENT_PORT: String(port) },
      encoding: 'utf8',
      timeout: 10000,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[channel\] agent=.*name=MCP Config App/);
    assert.match(result.stdout, /\[mcp\] \{"type":"stdio"/);
    assert.match(result.stdout, /\[bridge\].*--call agent_run_task/);
    assert.match(result.stdout, /\[tools\].*agent_run_task/);
    assert.match(result.stdout, /不会写入或修改任何 MCP 配置文件/);
    assert.doesNotMatch(result.stdout, /agentId=/);

    const status = await (await fetch(`http://127.0.0.1:${port}/api/mcp/status`)).json();
    assert.equal(status.agent.name, 'MCP Config App');
  } finally {
    server.kill('SIGTERM');
  }
});
