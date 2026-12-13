'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenCodeTransport, assistantText, basicHeader } = require('../../../src/services/conversations/opencodeTransport');
const { conversationBackend } = require('../conversation-executor');

const model = { providerID: 'local', id: 'test-chat' };
const env = { HOUSEHOLD_OPENCODE_MODELS: 'local/test-chat,local/other', HOUSEHOLD_OPENCODE_URL: 'http://opencode.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'synthetic-only' };
const reply = value => Response.json(value);
const messages = rows => reply({ data: rows });
const assistant = (text, id = 'msg_synthetic') => ({ id, type: 'assistant', finish: 'stop', model, agent: 'build',
  content: [{ type: 'reasoning', text: 'Never speak this internal text' }, { type: 'text', text }] });

function fixture(options = {}) {
  const calls = [], writes = [], deltas = [];
  let saved;
  const history = [];
  let pending, native;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    if (options.fetch) return options.fetch(path, init, calls);
    if (path === '/api/model') return reply({ data: [{ ...model, enabled: options.available !== false, name: 'Local test' }] });
    if (path === '/api/session' && init.method === 'POST') native = JSON.parse(init.body);
    if (path === '/api/session' || path === '/api/session/' + native?.id) return reply({ data: native });
    if (path.endsWith('/prompt')) {
      const { id, text } = JSON.parse(init.body);
      history.unshift({ id, type: 'user', text });
      pending = assistant(text === 'Encore' ? 'Deuxième réponse' : 'Bonjour!', 'reply-' + text);
    }
    if (path.endsWith('/message')) {
      const page = messages(history.slice(0, 3));
      if (pending) { history.unshift(pending); pending = null; }
      return page;
    }
    return reply({});
  };
  const request = { backend: 'opencode', turnId: 'synthetic-turn',
    session: { sessionId: 'synthetic-session', packId: 'personal_operator', scopeId: 'personal' },
    pack: { id: 'personal_operator' }, text: 'Salut', history: [],
    turnContext: 'Synthetic selected personal fact', signal: new AbortController().signal,
    onDelta: value => deltas.push(value) };
  const run = createOpenCodeTransport({ env, fetchImpl, pollMs: 1, timeoutMs: 200,
    persist: async (_id, value) => { if (options.persistFailure) throw new Error('Synthetic write failure'); saved = value; writes.push(value); } });
  return { run, request, calls, writes, deltas, saved: () => saved };
}

test('OpenCode posts the user text and reads back only the assistant reply', async () => {
  const f = fixture();
  const result = await f.run(f.request);
  assert.equal(result.text, 'Bonjour!');
  assert.deepEqual(f.deltas, ['Bonjour!']);
  assert.equal(f.saved().state, 'completed');
  assert.match(f.saved().sessionId, /^ses_/);
  const prompt = f.calls.find(call => call.path.endsWith('/prompt'));
  assert.equal(prompt.method, 'POST');
  assert.equal(prompt.body.text, 'Salut');
  assert.match(prompt.body.id, /^msg_/);
  // Reasoning parts never become the reply.
  assert.ok(!JSON.stringify(result).includes('Never speak'));
});

test('OpenCode authenticates with HTTP Basic and never leaks the password into the result', async () => {
  const f = fixture();
  await f.run(f.request);
  const expected = basicHeader('synthetic-only');
  assert.equal(f.calls[0].headers.Authorization, expected);
  assert.ok(!JSON.stringify(f.calls.map(c => c.headers)).includes('synthetic-only'));
});

test('OpenCode reuses one native session across turns and never creates a second', async () => {
  const f = fixture();
  const first = await f.run(f.request);
  const second = await f.run({ ...f.request, session: { ...f.request.session, openCodeRuntime: f.saved() },
    text: 'Encore', turnId: 'synthetic-turn-2' });
  assert.equal(first.text, 'Bonjour!');
  assert.equal(second.text, 'Deuxième réponse');
  assert.deepEqual(f.deltas, ['Bonjour!', 'Deuxième réponse']);
  assert.equal(f.calls.filter(call => call.path === '/api/session' && call.method === 'POST').length, 1);
  assert.equal(f.writes.at(-1).sessionId, first.runId);
  assert.equal(second.metadata.model, 'local/test-chat');
});

test('conversationBackend rejects opencode when it is not configured', () => {
  assert.throws(() => conversationBackend('opencode', {}), /OpenCode is not configured/);
  assert.equal(conversationBackend('opencode', env), 'opencode');
});

test('the canonical conversation schema retains the OpenCode session between HTTP turns', () => {
  const Conversation = require('../../../models/Conversation');
  const surfaceSession = { sessionId: 'synthetic', packId: 'personal_operator', modeId: 'personal',
    scopeId: 'personal', backend: 'opencode', openCodeRuntime: { sessionId: 'ses_synthetic', state: 'completed' } };
  const row = new Conversation({ surfaceSession });
  assert.equal(row.surfaceSession.validateSync(), undefined);
  assert.deepEqual(row.toObject().surfaceSession.openCodeRuntime, surfaceSession.openCodeRuntime);
});

test('a running OpenCode turn is never replayed through a second native turn', async () => {
  const f = fixture();
  const session = { sessionId: 'synthetic-session', packId: 'personal_operator', scopeId: 'personal',
    openCodeRuntime: { sessionId: 'ses_synthetic', state: 'running' } };
  await assert.rejects(f.run({ ...f.request, session }), /has not finished/);
});

test('assistantText reads the OpenCode message shape and ignores reasoning', () => {
  const rows = [{ type: 'user', text: 'Salut' }, assistant('Bonjour!')];
  assert.equal(assistantText(rows), 'Bonjour!');
  assert.equal(assistantText([]), '');
});

test('only a configured available model can dispatch; a missing default never selects an alternative', async () => {
  const f = fixture({ available: false });
  await assert.rejects(f.run(f.request), { code: 'OPENCODE_MODEL_UNAVAILABLE' });
  assert.ok(!f.calls.some(row => row.path === '/api/session' || row.path.endsWith('/prompt')));
  const unlisted = { ...f.request, session: { ...f.request.session, openCodeModel: 'external/free' } };
  await assert.rejects(f.run(unlisted), { code: 'OPENCODE_MODEL_UNAVAILABLE' });
});

test('Desktop changes cannot silently replace a persisted Nestor model', async () => {
  const f = fixture({ fetch: async path => path === '/api/model'
    ? reply({ data: [{ ...model, enabled: true }] })
    : reply({ data: { id: 'ses_original', model: { providerID: 'external', id: 'different' } } }) });
  f.request.session.openCodeModel = 'local/test-chat';
  f.request.session.openCodeRuntime = { sessionId: 'ses_original', state: 'completed', model: 'local/test-chat' };
  await assert.rejects(f.run(f.request), { code: 'OPENCODE_MODEL_CHANGED' });
  assert.ok(!f.calls.some(row => row.method === 'POST'));
});

test('a late Desktop message does not become the response to the earlier Nestor turn', async () => {
  const f = fixture({ fetch: async (path, init, calls) => {
    if (path === '/api/model') return reply({ data: [{ ...model, enabled: true }] });
    if (path === '/api/session') return reply({ data: JSON.parse(init.body) });
    const prompt = calls.find(call => call.path.endsWith('/prompt'));
    if (path.endsWith('/message') && prompt) return messages([
      assistant('Desktop response', 'msg_desktop_reply'), { type: 'user', id: 'msg_desktop_user' },
      assistant('Nestor response', 'msg_nestor_reply'), { type: 'user', id: prompt.body.id },
    ]);
    return messages([]);
  } });
  assert.equal((await f.run(f.request)).text, 'Nestor response');
});

test('the OpenCode deadline bounds a stalled initial read even with a caller signal', async () => {
  const external = new AbortController();
  const run = createOpenCodeTransport({ env, timeoutMs: 25,
    fetchImpl: (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
  const guard = setTimeout(() => external.abort(), 1000);
  try {
    await assert.rejects(run({ ...fixture().request, signal: external.signal }), { code: 'OPENCODE_TURN_TIMEOUT' });
    assert.equal(external.signal.aborted, false);
  } finally { clearTimeout(guard); }
});

test('a missing user row, a truncated history and caller cancellation cannot replay the native prompt', async () => {
  const f = fixture({ fetch: async path => {
    assert.ok(path.endsWith('/message'));
    return messages([assistant('Wrong page')]);
  } });
  f.request.session.openCodeRuntime = { sessionId: 'ses_original', state: 'running', before: [], messageId: 'msg_original', turnId: 'old' };
  await assert.rejects(f.run(f.request), { code: 'OPENCODE_TURN_RUNNING' });
  assert.equal((await f.run.reconcile(f.request.session)).settled, false);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.run({ ...f.request, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.calls.filter(row => row.method === 'POST').length, 0);
});

test('a local service URL alone does not qualify the underlying OpenCode model as local-only', async () => {
  const local = { ...env, HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' };
  assert.equal(conversationBackend('auto', local), 'agentx');
  assert.throws(() => conversationBackend('opencode', local), { code: 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY' });
  const run = createOpenCodeTransport({ env: local, fetchImpl: () => assert.fail('No native access') });
  await assert.rejects(run(fixture().request), { code: 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY' });
  await assert.rejects(run.reconcile(fixture().request.session), { code: 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY' });
});
