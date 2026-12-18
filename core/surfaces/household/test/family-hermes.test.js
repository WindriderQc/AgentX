'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { createHermesTurnProvider } = require('../../../src/services/conversations/hermesTurnProvider');
const { configuredFamilyHermes, conversationBackend, inputCapabilities } = require('../conversation-executor');
const { selectBackend, usesFamilyProvider, pinTask } = require('../family-hermes');

const env = { HOUSEHOLD_HERMES_URL: 'http://localhost:8001', HOUSEHOLD_HERMES_TOKEN: 'personal-synthetic-token',
  HOUSEHOLD_FAMILY_HERMES_URL: 'http://localhost:8002', HOUSEHOLD_FAMILY_HERMES_TOKEN: 'family-synthetic-token',
  HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: 'family-synthetic-provider', HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' };
const pack = { id: 'kidx_nestor', childSafe: true };
const family = { packId: pack.id, scopeId: 'family', backend: 'hermes' };
const choose = (extra = {}) => selectBackend({ req: { body: {} }, env, pack, scopeId: 'family',
  access: 'child', lane: 'hermes', choose: conversationBackend, ...extra });

test('only the separate, local Family runtime gets the Family provider', () => {
  assert.ok(configuredFamilyHermes(env));
  assert.equal(choose(), 'hermes');
  assert.equal(choose({ pack: { ...pack, id: 'kidx_reader' } }), 'agentx');
  assert.equal(choose({ scopeId: 'other' }), 'agentx');
  assert.equal(choose({ consumer: 'llmx' }), 'agentx');
  assert.equal(choose({ env: { ...env, HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' } }), 'agentx');
  for (const change of [{ HOUSEHOLD_FAMILY_HERMES_URL: 'https://example.org' },
    { HOUSEHOLD_FAMILY_HERMES_URL: env.HOUSEHOLD_HERMES_URL + '/' },
    { HOUSEHOLD_FAMILY_HERMES_TOKEN: env.HOUSEHOLD_HERMES_TOKEN },
    { HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: env.HOUSEHOLD_FAMILY_HERMES_TOKEN },
    { HOUSEHOLD_FAMILY_HERMES_TOKEN: '' }, { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: '' }]) {
    const bad = { ...env, ...change };
    assert.equal(configuredFamilyHermes(bad), false);
    assert.throws(() => choose({ env: bad }), { code: 'FAMILY_HERMES_UNAVAILABLE' });
    assert.throws(() => usesFamilyProvider(family, pack, bad), { code: 'FAMILY_HERMES_UNAVAILABLE' });
  }
  assert.throws(() => usesFamilyProvider({ ...family, llmx: {} }, pack, env));
  assert.equal(usesFamilyProvider({ ...family, backend: 'agentx' }, pack, env), false);
  assert.equal(usesFamilyProvider(family, pack, env), true);
});

test('a credentialed probe can test a new Family session before the default changes', () => {
  const probe = key => choose({ lane: 'agentx', req: { headers: { authorization: 'Bearer ' + key }, body: { backend: 'hermes' } } });
  assert.equal(probe(env.HOUSEHOLD_HERMES_TOKEN), 'agentx');
  assert.equal(probe(env.HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN), 'hermes');
  assert.equal(inputCapabilities(env).family.hermes, undefined);
  assert.deepEqual(inputCapabilities({ ...env, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'hermes' }).family.hermes,
    { attachments: false, ephemeral: false, textOnly: true });
});

test('a live provider grant accepts only the original text and one local stream', async () => {
  const app = express(), provider = createHermesTurnProvider({ token: 'test-only', persona: () => 'Famille' });
  app.post('/provider', express.json(), provider.handle);
  let hits = 0;
  const slot = provider.bind('Bonjour', async (role, push) => {
    assert.equal(role, 'Famille');
    hits++;
    push('Ça ');
    return { text: 'Ça va !', metadata: { usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 } } };
  });
  const messages = [{ role: 'system', content: slot.instructions }, { role: 'user', content: 'Bonjour' }];
  const post = (overrides, key = 'test-only') => request(app).post('/provider').set('Authorization', 'Bearer ' + key)
    .send({ messages, model: 'agentx-primary', stream: true, stream_options: { include_usage: true }, ...overrides });
  await post({}, 'wrong').expect(401);
  await post({ model: 'other' }).expect(400);
  await post({ tools: [{}] }).expect(400);
  await post({ messages: [...messages, messages[1]] }).expect(400);
  await post({ messages: [messages[0], { role: 'user', content: 'Other' }] }).expect(409);
  assert.equal(hits, 0);
  const response = await post({}).expect(200);
  const parts = response.text.trim().split('\n\n').map(v => v.slice(6));
  assert.equal(parts.pop(), '[DONE]');
  assert.equal(JSON.parse(parts.pop()).usage.total_tokens, 13);
  assert.equal(parts.map(line => JSON.parse(line).choices[0].delta.content).join(''), 'Ça va !');
  await post({}).expect(409);
  assert.equal(hits, 1);
  slot.close();
});

test('unconfigured child scope cannot inherit a personal Hermes default', () => {
  const global = { ...env, HOUSEHOLD_CONVERSATION_BACKEND: 'hermes' };
  assert.throws(() => choose({ env: global, lane: null }), { code: 'HERMES_SCOPE' });
  assert.equal(choose({ lane: 'agentx', env: global }), 'agentx');
});

test('raw continuations resolve the Family task and reject unresolved or remote pins', async () => {
  const task = { model: 'fixture', hostUrl: 'http://127.0.0.1', contextSize: 32000, pinAligned: true, topology: { role: 'conversation' } };
  const routing = change => ({ getEffectiveSnapshot: async () => ({ tasks: { family: { ...task, ...change } } }) });
  const body = { taskType: 'family' }, options = {};
  await pinTask(routing({}), body, options);
  assert.deepEqual(body, { taskType: 'family', model: 'fixture', options: { num_ctx: 32000 } });
  assert.deepEqual(options, { hostUrl: task.hostUrl, topology: task.topology });
  for (const change of [{ pinAligned: false }, { contextSize: null }, { model: 'agentx-primary' },
    { model: 'fixture:cloud' }, { hostUrl: 'https://example.com' }]) {
    await assert.rejects(pinTask(routing(change), { taskType: 'family' }, {}));
  }
});
