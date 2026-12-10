'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenCodeTransport, assistantText, basicHeader } = require('../../../src/services/conversations/opencodeTransport');
const { conversationBackend } = require('../conversation-executor');

const env = { HOUSEHOLD_OPENCODE_URL: 'http://opencode.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'synthetic-only' };
const reply = value => Response.json(value);
const messages = rows => reply({ data: rows });
const assistant = (text, id = 'msg_synthetic') => ({ id, type: 'assistant', finish: 'stop', agent: 'build',
  content: [{ type: 'reasoning', text: 'Never speak this internal text' }, { type: 'text', text }] });

function fixture(options = {}) {
  const calls = [], writes = [], deltas = [];
  let saved;
  const history = [];
  let pending;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    if (options.fetch) return options.fetch(path, init, calls);
    if (path === '/api/session' && init.method === 'POST') return reply({ data: { id: 'ses_synthetic' } });
    if (path.endsWith('/prompt')) {
      const { text } = JSON.parse(init.body);
      history.unshift({ id: 'user-' + text, type: 'user', text });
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
  assert.equal(f.saved().sessionId, 'ses_synthetic');
  const prompt = f.calls.find(call => call.path.endsWith('/prompt'));
  assert.equal(prompt.method, 'POST');
  assert.deepEqual(prompt.body, { text: 'Salut' });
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
  assert.equal(f.writes.at(-1).sessionId, 'ses_synthetic');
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
