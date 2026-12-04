const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visagent-mcp-test-'));
process.env.VISAGENT_DATA_DIR = dataDir;

const { agentRegistry } = require(path.join(root, 'dist/server/services/agent-registry.js'));
const { mcpBridgeService } = require(path.join(root, 'dist/server/services/mcp-bridge.service.js'));
const { aiService } = require(path.join(root, 'dist/server/services/ai.service.js'));
const { MCP_TOOL_DEFINITIONS } = require(path.join(root, 'dist/server/mcp-tools.js'));

test('MCP tools never expose agentId and cover task reading plus GUI control', () => {
  const names = MCP_TOOL_DEFINITIONS.map((tool) => tool.name);
  assert.ok(names.includes('agent_info'));
  assert.ok(names.includes('agent_tasks_read'));
  assert.ok(names.includes('agent_task_update'));
  assert.ok(names.includes('agent_run_task'));
  assert.ok(names.includes('agent_stop'));
  assert.ok(names.includes('desktop_screenshot'));
  assert.ok(names.includes('desktop_click'));
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.equal(Object.prototype.hasOwnProperty.call(tool.inputSchema?.properties || {}, 'agentId'), false, `${tool.name} must not accept agentId`);
  }
});

test('MCP bridge only operates on the explicitly bound app agent', async () => {
  const agent = agentRegistry.create({ name: 'MCP Test App', enabled: true });
  const bound = mcpBridgeService.bind(agent.id);
  assert.equal(bound.agentId, agent.id);

  const created = await mcpBridgeService.callTool('agent_task_create', {
    title: '测试任务', goal: '读取并执行步骤', steps: ['打开应用', '确认结果'],
  });
  const taskId = created.data.task.id;
  const read = await mcpBridgeService.callTool('agent_tasks_read', { limit: 5 });
  assert.match(read.content, /打开应用/);
  assert.match(read.content, /确认结果/);

  const updated = await mcpBridgeService.callTool('agent_task_update', { taskId, status: 'running', result: '正在执行' });
  assert.equal(updated.data.task.status, 'running');

  const originalRun = aiService.run;
  aiService.run = async (_agentId, task, sink) => {
    assert.equal(task, '完成整个任务');
    sink({ type: 'message', data: { message: { role: 'assistant', content: '任务完成。' } } });
    return { ok: true, runId: 'mock-run' };
  };
  try {
    const delegated = await mcpBridgeService.callTool('agent_run_task', { task: '完成整个任务' });
    assert.match(delegated.content, /任务完成/);
    assert.equal(delegated.data.ok, true);
  } finally {
    aiService.run = originalRun;
  }

  const stopped = await mcpBridgeService.callTool('agent_stop', {});
  assert.equal(Boolean(stopped.error), false);
  assert.match(stopped.content, /没有正在运行|Stop requested/);

  mcpBridgeService.unbind();
  await assert.rejects(
    () => mcpBridgeService.callTool('agent_info', {}),
    /没有应用 Agent 被添加到当前对话/
  );
});
