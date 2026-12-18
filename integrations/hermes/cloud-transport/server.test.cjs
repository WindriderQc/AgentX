'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { select, nativeHeaders, pickFree } = require('./routes.cjs');
const { server } = require('./server.cjs');

const fixture = () => ({ agents: { entries: { specialist: { model: { primary: 'openai/example',
  fallbacks: ['metered/example', 'openrouter/org/test:free'] } } } },
models: { providers: {
  openai: { models: [{ id: 'example', api: 'openai-chatgpt-responses',
    baseUrl: 'https://chatgpt.com/backend-api/codex', contextWindow: 8192 }] },
  openrouter: { models: [{ id: 'org/test:free', api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1', contextWindow: 8192 }] }
} } });
const token = 'local'.repeat(10);
const admitted = { escalation: { cloud_allowed: true, gate_basis: 'cloud_spend', recommendation: 'allow' } };

async function harness(t, gates = [admitted, admitted], subscription) {
  const calls = [], receipts = [];
  const service = server({ token, core: 'http://localhost', routes: async () => ({
    ...select(fixture(), 'specialist', undefined, subscription), headers: async () => ({ authorization: 'Bearer upstream' }) }),
  async send(url, options) {
    assert.equal(options.redirect, 'error');
    if (url instanceof URL) {
      assert.equal(url.pathname, '/api/budget/escalation-recommendation');
      const result = gates.shift();
      if (result === undefined) throw new Error('gate is offline');
      return Response.json(result);
    }
    calls.push({ url, body: JSON.parse(options.body), headers: options.headers });
    return new Response('data: done\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }, report: r => receipts.push(r) });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const post = (body = { model: 'example' }, path = '/responses', key = token) =>
    fetch('http://127.0.0.1:' + service.address().port + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + key, 'x-api-key': 'private' }, body: JSON.stringify(body)
    });
  return { post, calls, receipts };
}

test('model and endpoint come from the authorized native profile only', () => {
  const config = fixture();
  assert.equal(select(config, 'specialist').backup.id, 'org/test:free');
  config.agents.entries.specialist.model.fallbacks = ['openrouter/org/test'];
  assert.equal(select(config, 'specialist').backup, null);
  for (const change of [{ baseUrl: 'https://different.invalid' }, { api: 'openai-completions' }]) {
    const invalid = fixture();
    Object.assign(invalid.models.providers.openai.models[0], change);
    assert.throws(() => select(invalid, 'specialist'));
  }
});

test('lock a single OAuth identity and reject a substituted API key', async () => {
  const profiles = { one: { type: 'oauth', provider: 'openai' } };
  const sdk = { resolveAgentDir: () => 'dir', resolveAgentWorkspaceDir: () => 'workspace',
    ensureAuthProfileStoreAsync: () => ({ profiles }), resolveProviderAuthProfileMetadataAsync: () => ({ accountId: 'one' }),
    resolveApiKeyForProvider({ lockedProfile, profileId }) {
      assert.equal(lockedProfile, true);
      return { mode: 'oauth', profileId, apiKey: 'ephemeral' };
    } };
  const resolve = () => nativeHeaders(fixture(), 'specialist', { provider: 'openai' }, async () => sdk);
  assert.equal((await resolve())['chatgpt-account-id'], 'one');
  sdk.resolveApiKeyForProvider = () => ({ mode: 'api_key', profileId: 'one', apiKey: 'paid' });
  await assert.rejects(resolve);
  profiles.two = profiles.one;
  sdk.resolveApiKeyForProvider = () => assert.fail('ambiguous OAuth');
  await assert.rejects(resolve, /Unverified/);
});

test('budget denial, malformed evidence and a closure after refresh all prevent the POST', async t => {
  for (const gates of [[], [{}], [{ escalation: { cloud_allowed: false } }], [admitted, {}], [admitted]]) {
    const { post, calls } = await harness(t, gates);
    assert.ok([403, 503].includes((await post()).status));
    assert.deepEqual(calls, []);
  }
});

test('no foreign token, model, endpoint or hosted tool', async t => {
  const { post, calls } = await harness(t);
  assert.equal((await post({}, '/responses', 'other')).status, 401);
  assert.equal((await post({}, '/models')).status, 404);
  for (const change of [{ model: 'other' }, { store: true }, { tools: [{ type: 'web_search' }] }]) {
    assert.equal((await post({ model: 'example', ...change })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test('one streaming POST, no client secrets, no persistence, no implicit retry', async t => {
  const { post, calls, receipts } = await harness(t);
  const body = { model: 'example', stream: true, tools: [{ type: 'function', name: 'read' }] };
  assert.equal(await (await post(body)).text(), 'data: done\n\n');
  assert.equal((await post()).status, 503);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { ...body, instructions: '', store: false });
  assert.equal(calls[0].headers.authorization, 'Bearer upstream');
  assert.equal(calls[0].headers['x-api-key'], undefined);
  assert.deepEqual(receipts, [{ provider: 'openai', model: 'example', status: 200 }]);
});

test('the backup cannot select a metered alternative or plugin', async t => {
  const { post, calls } = await harness(t, Array(10).fill(admitted));
  const body = { model: 'org/test:free' };
  for (const change of [{ models: ['paid'] }, { plugins: ['web'] }, { model: 'org/test' }]) {
    assert.equal((await post({ ...body, ...change }, '/chat/completions')).status, 403);
  }
  assert.equal((await post(body, '/chat/completions')).status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.provider, { allow_fallbacks: false });
});

test('a replacement must be both configured locally and available with free I/O and tools', () => {
  const config = fixture();
  const provider = config.models.providers.openrouter;
  provider.models.push({ ...provider.models[0], id: 'org/current:free' });
  const live = { id: 'org/current:free', supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } };
  for (const change of [{ id: 'other:free' }, { supported_parameters: [] }, { pricing: { prompt: '1' } }]) {
    assert.throws(() => pickFree(config, [{ ...live, ...change }]));
  }
  const pin = pickFree(config, [live]);
  assert.equal(select(config, 'specialist', pin).backup.id, live.id);
  for (const unsafe of ['other:free', 'org/current', null]) {
    assert.throws(() => select(config, 'specialist', unsafe));
  }
});

test('only a valid Core cloud verdict is accepted at both checks', async t => {
  const bad = [{ ...admitted, success: 'false' }, { ...admitted, ok: 0 }, { data: admitted },
    { escalation: { ...admitted.escalation, gate_basis: 'total_tokens' } }];
  for (const rule of bad) {
    for (const gates of [[rule, admitted], [admitted, rule]]) {
      const { post, calls } = await harness(t, gates);
      assert.equal((await post()).status, 403);
      assert.deepEqual(calls, []);
    }
  }
});

test('disconnect during native route discovery prevents any further work', async t => {
  const waiting = Promise.withResolvers(), unblock = Promise.withResolvers(), closed = Promise.withResolvers();
  let called = false;
  const service = server({ token, routes: async () => {
    waiting.resolve();
    await unblock.promise;
    return select(fixture(), 'specialist');
  }, core: 'http://localhost', send: async () => { called = true; return Response.json(admitted); } });
  service.on('request', (_, res) => res.once('close', () => closed.resolve()));
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const abort = new AbortController();
  const request = fetch('http://127.0.0.1:' + service.address().port + '/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model: 'example' }), signal: abort.signal });
  await waiting.promise;
  abort.abort();
  await assert.rejects(request);
  await closed.promise;
  unblock.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(called, false);
});

const subscription = { agentId: 'specialist', provider: 'openai', model: 'second',
  contextWindow: 8192, api: 'openai-chatgpt-responses', billing: 'included' };

test('subscription backup is a distinct included model tied to this account scope', () => {
  const selectPin = pin => select(fixture(), 'specialist', undefined, pin);
  const { main, backup } = selectPin(subscription);
  assert.equal(backup.endpoint, main.endpoint);
  for (const change of [{ model: main.id }, { provider: 'other' }, { model: '../outside' },
    { billing: 'paid' }, { contextWindow: 0 }, { api: 'completions' }, { agentId: 'other' }]) {
    assert.throws(() => selectPin({ ...subscription, ...change }));
  }
  assert.throws(() => select(fixture(), 'specialist', 'org/test:free', subscription));
});

test('a subscription pin removes the free route and only accepts Responses for both models', async t => {
  const { post, calls } = await harness(t, Array(4).fill(admitted), subscription);
  assert.equal((await post({ model: 'org/test:free' }, '/chat/completions')).status, 403);
  assert.equal((await post({ model: 'second' }, '/chat/completions')).status, 403);
  for (const model of ['example', 'second']) assert.equal((await post({ model })).status, 200);
  assert.deepEqual(calls.map(c => c.body.model), ['example', 'second']);
  assert.ok(calls.every(c => c.url === 'https://chatgpt.com/backend-api/codex/responses'));
});

const primary = { ...subscription, model: 'first', contextWindow: 16384 };

test('a subscription pair validates each role and keeps the native profile intact', () => {
  const config = fixture();
  const pair = { ...subscription, primary };
  const routes = pin => select(config, 'specialist', undefined, pin);
  const native = routes().main;
  assert.deepEqual(routes(pair), {
    main: { ...native, id: 'first', context: 16384 },
    backup: { ...native, id: 'second', context: 8192 }
  });
  assert.deepEqual(routes({ ...pair, model: native.id }).backup, native);
  assert.deepEqual(routes(subscription).main, native);
  assert.deepEqual(config, fixture());
  for (const invalid of [null, {}, subscription, { ...primary, model: 'org/third' },
    { ...primary, billing: 'metered' }, { ...primary, contextWindow: 1.5 }, { ...primary, provider: 'openrouter' },
    { ...primary, api: 'completions' }, { ...primary, agentId: 'other' }]) {
    assert.throws(() => routes({ ...pair, primary: invalid }), /Unverified/);
  }
  assert.throws(() => routes({ ...pair, billing: 'metered' }), /Unverified/);
  assert.throws(() => select(config, 'specialist', 'org/test:free', pair), /Unverified/);
  config.models.providers.openai.models[0].baseUrl = 'https://other.invalid';
  assert.throws(() => routes(pair), /Unverified/);
});

test('the relay admits only the selected pair and rechecks the budget on fallback', async t => {
  const { post, calls } = await harness(t, [admitted, admitted, admitted, {}, admitted, admitted],
    { ...subscription, primary });
  assert.equal((await post({ model: 'example' })).status, 403);
  assert.equal((await post({ model: 'org/test:free' }, '/chat/completions')).status, 403);
  assert.equal((await post({ model: 'first' })).status, 200);
  assert.equal((await post({ model: 'second' })).status, 403);
  assert.equal((await post({ model: 'second' })).status, 200);
  assert.deepEqual(calls.map(c => c.body.model), ['first', 'second']);
  assert.ok(calls.every(c => c.url === 'https://chatgpt.com/backend-api/codex/responses'));
});
