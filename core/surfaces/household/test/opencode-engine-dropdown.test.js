'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../public/conversation-page.js'), 'utf8');
function engines() {
  const context = { window: {} };
  vm.runInNewContext(page, context);
  return context.window.ConversationEngines;
}

test('the engine picker offers OpenCode only when it is configured, personal only', () => {
  const policy = engines();
  const configured = { opencodeConfigured: true, openclawConfigured: false };
  assert.deepEqual([...policy.available(configured, false)], ['agentx', 'opencode']);
  assert.deepEqual([...policy.available(configured, true)], ['agentx']);
  assert.equal(policy.choose(configured, false, 'opencode'), 'opencode');
  assert.equal(policy.choose(configured, false, 'hermes'), 'agentx');
  assert.equal(policy.label('opencode'), 'OpenCode');
});

test('a local-only household never offers OpenCode', () => {
  const policy = engines();
  const runtime = { protectedSourcesLocalOnly: true, opencodeConfigured: true, hermesConfigured: true };
  assert.deepEqual([...policy.available(runtime, false)], ['agentx']);
  assert.equal(policy.choose(runtime, false, 'opencode'), 'agentx');
});

test('the runtime catalog reports opencodeConfigured', () => {
  const executor = fs.readFileSync(path.join(__dirname, '../conversation-executor.js'), 'utf8');
  assert.match(executor, /configuredOpenCode/);
  const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.match(index, /opencodeConfigured: configuredOpenCode\(conversationEnv\)/);
});
