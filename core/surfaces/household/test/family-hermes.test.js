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

test('Family carries the local generation and Hermes delivery marks on the same native clock', async t => {
  const { createFamilyHermes } = require('../family-hermes');
  const { householdUserText } = require('../../../src/services/conversations/protectedSources');
  const { serverTimingsOf } = require('../turn-phases');
  let now = Date.now(), payload;
  t.mock.method(Date, 'now', () => now);
  const session = { ...family, sessionId: 'synthetic' }, run_id = 'run_synthetic', output = 'Samedi.';
  const delivered = [];
  const service = createFamilyHermes({ env,
    persist: async () => { now += 10; },
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') {
        payload = JSON.parse(init.body);
        now += 20;
        return Response.json({ run_id });
      }
      if (url.endsWith('/events')) {
        const messages = [{ role: 'system', content: '<family-persona>Fixture</family-persona>\n' + payload.instructions }, ...payload.input];
        const headers = { authorization: 'Bearer ' + env.HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN };
        await service.handle({ headers, body: { model: 'agentx-primary', messages, stream: true } },
          { once() {}, set() {}, write() {}, end() {} });
        assert.deepEqual(delivered, [], 'only the native stream can deliver the reply');
        now += 40;
        return new Response('data: ' + JSON.stringify({ run_id, event: 'message.delta', delta: output }) + '\n\n');
      }
      return Response.json({ run_id, status: 'completed', output });
    } });
  const result = await service.execute({ session, pack, turnId: 'fixture', channel: 'voice',
    [householdUserText]: 'Et demain ?', onDelta: delta => delivered.push(delta) }, async local => {
    local.onDelta(' ');
    now += 30;
    local.onDelta('Sam');
    now += 6;
    local.onDelta('edi.');
    return { text: ' ' + output, metadata: { model: 'fixture' } };
  });
  assert.deepEqual(delivered, [output]);
  assert.equal(result.metadata.runId, run_id);
  assert.deepEqual(serverTimingsOf({ agent: result.metadata.phases }).serverTimings.agent,
    { accepted: 20, generating: 60, firstDelta: 106 });
  assert.equal(session.hermesRuntime.phases, undefined);
  assert.equal(session.hermesRuntime.providerTiming, undefined);
});

// Drive the native callback in memory, independently of context availability.
function contextTurn({ resolveFamilyContext, onGrant, signal, turnContext }) {
  const { createFamilyHermes } = require('../family-hermes');
  const { householdUserText } = require('../../../src/services/conversations/protectedSources');
  const run_id = 'run_context', text = 'Et après ?', output = 'Dimanche.';
  const journal = [], calls = [], bodies = [];
  let payload, failed = false;
  async function invoke({ token = env.HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN, input = text, onClose } = {}) {
    const messages = [{ role: 'system', content: '<family-persona>Fixture</family-persona>\n' + payload.instructions },
      { role: 'user', content: input }];
    let code = 200;
    await service.handle({ headers: { authorization: 'Bearer ' + token }, body: { messages, model: 'agentx-primary' } }, {
      once(event, close) { onClose?.(close); },
      status(value) { code = value; return this; },
      json(body) { bodies.push(body); }
    });
    return code;
  }
  const service = createFamilyHermes({ env,
    persist: async (_id, row) => journal.push(row),
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') {
        payload = JSON.parse(init.body);
        return Response.json({ run_id });
      }
      if (url.endsWith('/events')) {
        failed = (await onGrant(invoke)) !== 200;
        const event = failed ? { event: 'run.failed' } : { event: 'message.delta', delta: output };
        return new Response('data: ' + JSON.stringify({ run_id, ...event }) + '\n\n');
      }
      return Response.json({ run_id, status: failed ? 'failed' : 'completed', output });
    } });
  const result = service.execute({ pack, session: { ...family, sessionId: 'fixture' }, turnId: 'fixture', channel: 'voice',
    [householdUserText]: text, turnContext, resolveFamilyContext, signal, agentxInstructions: 'Policy' }, async request => {
      calls.push(request);
      return { text: output, metadata: {} };
    });
  return { result, calls, journal, bodies };
}

test('Family context joins the authenticated grant once, before local inference and outside the native journal', async () => {
  const context = '  Private fixture\nExact wording.  ';
  const pending = Promise.withResolvers();
  let reads = 0;
  const turn = contextTurn({
    resolveFamilyContext: () => { reads++; return pending.promise; },
    onGrant: async invoke => {
      assert.equal(await invoke({ token: 'wrong' }), 401);
      assert.equal(await invoke({ input: 'Changed' }), 409);
      assert.equal(reads, 0);
      const response = invoke();
      assert.equal(await invoke(), 409, 'grant consumed before the await');
      assert.equal(reads, 1);
      assert.equal(turn.calls.length, 0);
      pending.resolve(context);
      return response;
    }
  });
  assert.equal((await turn.result).text, 'Dimanche.');
  const direct = contextTurn({ turnContext: context, onGrant: invoke => invoke() });
  await direct.result;
  for (const { calls, journal, bodies } of [turn, direct]) {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].turnContext, context);
    assert.equal(calls[0].agentxInstructions, 'Policy\n\nFixture');
    assert.equal(calls[0].backend, 'agentx');
    assert.equal(typeof calls[0].bindFamilyTask, 'function');
    assert.equal('resolveFamilyContext' in calls[0], false);
    assert.deepEqual(journal.map(row => row.state), ['dispatching', 'running', 'completed']);
    assert.deepEqual(Object.keys(journal[0].body).sort(), ['input', 'instructions']);
    assert.doesNotMatch(JSON.stringify([journal, bodies]), /Private fixture/);
  }
});

test('Family refuses failed or invalid context without disclosing it or using a stale prompt', async () => {
  for (const resolveFamilyContext of [async () => { throw new Error('Private fixture'); }, async () => ({})]) {
    const turn = contextTurn({ resolveFamilyContext, turnContext: 'Stale', onGrant: invoke => invoke() });
    await assert.rejects(turn.result, { code: 'FAMILY_CONTEXT_UNAVAILABLE', message: 'Family context is unavailable.' });
    assert.equal(turn.calls.length, 0);
    assert.doesNotMatch(JSON.stringify([turn.journal, turn.bodies]), /Private fixture|Stale/);
    assert.equal(turn.journal.at(-1).state, 'failed');
  }
});

test('browser cancellation before or during recall and provider disconnect prevent local inference', async () => {
  for (const mode of ['before', 'during', 'disconnect']) {
    let close, reads = 0;
    const cancel = new AbortController();
    const turn = contextTurn({ signal: cancel.signal,
      onGrant: invoke => {
        if (mode === 'before') cancel.abort();
        return invoke({ onClose: listener => { close = listener; } });
      },
      resolveFamilyContext: async () => {
        reads++;
        if (mode === 'disconnect') close();
        else cancel.abort();
        return 'Private fixture';
      }
    });
    await assert.rejects(turn.result, { name: 'AbortError' });
    assert.equal(reads, mode === 'before' ? 0 : 1);
    assert.equal(turn.calls.length, 0);
  }
});
