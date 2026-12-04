const assert = require('node:assert/strict');
const test = require('node:test');
const { buildChatReference, buildChatPrompt } = require('../dist/reference.js');

test('carried MCP reference is temporary and bound to the selected app agent', () => {
  const reference = buildChatReference(
    { agentId: 'agent-1', name: '微信', category: 'IM' },
    {
      command: '/usr/bin/node',
      args: ['/tmp/mcp.js'],
      env: { VISAGENT_DATA_DIR: '/tmp/visagent', VISAGENT_PORT: '8787' },
      tools: ['agent_tasks_read', 'agent_task_update', 'desktop_screenshot'],
    }
  );
  assert.match(reference, /\[channel\] agent=agent-1 name=微信 type=IM/);
  assert.match(reference, /\[mcp\] \{"type":"stdio"/);
  assert.match(reference, /"VISAGENT_DATA_DIR"/);
  assert.match(reference, /\[bridge\].*--call agent_tasks_read/);
  assert.match(reference, /\[tools\] agent_tasks_read agent_task_update desktop_screenshot/);
  assert.match(reference, /不写入或修改任何 MCP 配置文件/);
  assert.doesNotMatch(reference, /agentId=/);
});

test('chat prompt asks the external AI to read and execute stored steps', () => {
  const prompt = buildChatPrompt({ agentId: 'agent-1', name: '微信' }, '[tools] agent_tasks_read', true);
  assert.match(prompt, /agent_tasks_read/);
  assert.match(prompt, /agent_task_update/);
  assert.match(prompt, /desktop_screenshot/);
  assert.match(prompt, /不要修改任何 MCP 配置/);
});
