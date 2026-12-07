const { test } = require('node:test');
const assert = require('node:assert/strict');
const { matchIdentity } = require('../dist/server/services/app-resolver.service.js');

const devtools = {
  pid: 1,
  name: '微信开发者工具',
  bundleId: 'com.github.Electron',
  path: '/Applications/wechatwebdevtools.app',
  windowTitles: [],
};

test('path identity matches the exact app bundle', () => {
  assert.equal(matchIdentity(devtools, { path: '/Applications/wechatwebdevtools.app' }), 100);
  assert.equal(matchIdentity(devtools, { path: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron' }), 0);
});

test('path identity never matches similar-name apps', () => {
  const wechat = { ...devtools, name: '微信', bundleId: 'com.tencent.xinWeChat', path: '/Applications/WeChat.app' };
  assert.equal(matchIdentity(wechat, { path: devtools.path }), 0);
  const helper = { ...devtools, name: '“企业微信”网页内容', bundleId: 'com.apple.WebKit.WebContent', path: '' };
  assert.equal(matchIdentity(helper, { path: devtools.path }), 0);
});

test('bundle id must match exactly, not by shared tail', () => {
  assert.equal(matchIdentity(devtools, { bundleId: 'com.github.Electron' }), 80);
  assert.equal(matchIdentity(devtools, { bundleId: 'com.electron.other' }), 0);
  assert.equal(matchIdentity(devtools, { bundleId: 'electron' }), 0);
});

test('name fallback rejects short substring matches', () => {
  assert.equal(matchIdentity(devtools, { name: '微信开发者工具' }), 60);
  assert.equal(matchIdentity({ ...devtools, name: '微信' }, { name: '微信开发者工具' }), 0);
});

test('no identity never matches', () => {
  assert.equal(matchIdentity(devtools, {}), 0);
});
