const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
process.env.VISAGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'visagent-ai-stop-'));

const { agentRegistry } = require(path.join(root, 'dist/server/services/agent-registry.js'));
const { aiService } = require(path.join(root, 'dist/server/services/ai.service.js'));

test('a failed AI run still emits run_end so the UI never stays stuck running', async () => {
  const agent = agentRegistry.create({ name: 'Stop Test App', enabled: true });
  const events = [];
  const result = await aiService.run(agent.id, '测试', (event) => events.push(event));

  assert.equal(result.ok, false);
  assert.match(result.error, /API Key/);
  const starts = events.filter((e) => e.type === 'run_start');
  const ends = events.filter((e) => e.type === 'run_end');
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].data.ok, false);
  assert.deepEqual(aiService.runningAgentIds, []);
});
