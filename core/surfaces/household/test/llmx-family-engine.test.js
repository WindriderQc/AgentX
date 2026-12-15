'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { registerNativeConsumers } = require('../native-consumers');
const { conversationBackend } = require('../conversation-executor');

const policy = {
  HOUSEHOLD_CONVERSATION_BACKEND: 'auto', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
  HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'agentx',
  OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:1', OPENCLAW_GATEWAY_TOKEN: 'fixture'
};

async function newSession({ profile = 'family', body = {}, env = policy } = {}) {
  const app = express();
  registerNativeConsumers(app, { express, standardJsonParser: express.json(), conversationEnv: env,
    registerBrowserSessionControls() {},
    createPersonaSession: () => (req, res) => {
      res.json({ engine: conversationBackend(req.body.backend, env), pack: req.body.packId, scope: req.body.scopeId });
    } });
  const prefix = '/api/consumers/nestor/v1/llmx' + (profile === 'family' ? '/family' : '');
  return (await request(app).post(prefix + '/sessions').send(body).expect(200)).body;
}

test('a new implicit Family Forge under explicit-input-only selects the authorized local scene engine', async () => {
  assert.deepEqual(await newSession(), { engine: 'agentx', pack: 'kidx_nestor', scope: 'family' });
});

test('a new implicit Personal Forge can open a scene independently of the Family engine', async () => {
  const result = await newSession({ profile: 'personal', env: { ...policy, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'openclaw' } });
  assert.deepEqual(result, { engine: 'agentx', pack: 'personal_operator', scope: 'personal' });
});

test('explicit engine requests and other Forge policies keep their selection', async () => {
  for (const options of [
    { profile: 'personal', body: { backend: 'openclaw' } }, { profile: 'personal', body: { backend: 'auto' } },
    { profile: 'personal', env: { ...policy, HOUSEHOLD_CONVERSATION_BACKEND: 'openclaw' } },
    { profile: 'personal', env: { ...policy, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'false' } },
    { body: { backend: 'openclaw' } }, { body: { backend: 'auto' } },
    { env: { ...policy, HOUSEHOLD_CONVERSATION_BACKEND: 'openclaw' } },
    { env: { ...policy, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'false' } },
    { env: { ...policy, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: '' } },
    { env: { ...policy, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'openclaw' } }
  ]) assert.equal((await newSession(options)).engine, 'openclaw', JSON.stringify(options));
});
