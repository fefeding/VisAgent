'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'visagent-test-'));
process.env.VISAGENT_DATA_DIR = tmp;

const { WorkspaceService } = require('../dist/server/services/workspace.service.js');
const workspace = new WorkspaceService();

const A = 'agent-app-a';
const B = 'agent-app-b';

test('每个应用的任务队列相互隔离', () => {
  const taskA = workspace.createTask(A, { title: 'A 的任务', goal: '在 A 中发送文件' });
  assert.equal(workspace.getTasks(A).tasks.length, 1);
  assert.equal(workspace.getTasks(B).tasks.length, 0);
  const updated = workspace.updateTask(A, taskA.id, { status: 'done', result: '完成' });
  assert.equal(updated.status, 'done');
  assert.equal(updated.result, '完成');
});

test('每个应用的流程与事实记忆相互隔离，且同目标更新而非重复', () => {
  const first = workspace.rememberWorkflow(A, { goal: '查看账单', steps: ['打开应用', '进入账单'] });
  const again = workspace.rememberWorkflow(A, { goal: '查看账单', steps: ['打开应用', '进入账单', '筛选月份'] });
  assert.equal(again.id, first.id);
  assert.equal(again.saveCount, 2);
  assert.equal(again.steps.length, 3);
  workspace.rememberFact(A, { content: '默认进入工作台' });
  assert.equal(workspace.getMemory(A).workflows.length, 1);
  assert.equal(workspace.getMemory(B).workflows.length, 0);
  assert.equal(workspace.getMemory(B).facts.length, 0);
});

test('对话独立落盘，清理一个应用不影响另一个', () => {
  workspace.appendMessages(A, [{ id: 'm1', role: 'user', content: '你好 A', at: Date.now(), display: true }]);
  workspace.appendMessages(B, [{ id: 'm2', role: 'user', content: '你好 B', at: Date.now(), display: true }]);
  assert.equal(workspace.getConversation(A).messages[0].content, '你好 A');
  workspace.clearConversation(A);
  assert.equal(workspace.getConversation(A).messages.length, 0);
  assert.equal(workspace.getConversation(B).messages[0].content, '你好 B');
});

test('异常中断的 running 任务标记为失败', () => {
  const task = workspace.createTask(A, { title: '未完成任务', goal: '测试' });
  workspace.updateTask(A, task.id, { status: 'running' });
  workspace.markStaleTasksFailed(A);
  const found = workspace.getTasks(A).tasks.find((t) => t.id === task.id);
  assert.equal(found.status, 'failed');
  assert.ok(found.finishedAt);
});
