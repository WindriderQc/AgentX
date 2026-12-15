'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserSessionControls } = require('../browser-session-controls');
const { createAgentClient } = require('../conversation-agent');

const sessionId = '11111111-1111-4111-8111-111111111111';
const turnId = '33333333-3333-4333-8333-333333333333';
const runId = 'resp_22222222-2222-4222-8222-222222222222';
const env = { OPENCLAW_GATEWAY_URL: 'ws://gateway:18789', OPENCLAW_GATEWAY_TOKEN: 'test-only' };
const row = data => Buffer.from('data: ' + JSON.stringify(data) + '\n\n');

test('the exact Hermes result read reconciles only its matching pending native turn', async () => {
  const routes = {}, reads = [];
  const router = { get(path, handler) { routes[path] = handler; }, post() {} };
  const session = { sessionId, packId: 'personal_operator', scopeId: 'personal', modeId: 'personal',
    backend: 'hermes', hermesRuntime: { turnId } };
  let recovered = false;
  const activePersonaTurns = new Map();
  const register = createBrowserSessionControls({ personas: router, activePersonaTurns,
    conversations: {
      getSession: async () => session,
      getTurn: async filter => {
        reads.push(filter);
        if (filter.clientTurnId !== turnId) return null;
        return { sessionId, clientTurnId: turnId, outcome: recovered ? 'completed' : 'pending', replyText: recovered ? '17 W' : '',
          display: recovered ? [{ id: 'b1', kind: 'page', body: 'home-assistant-panel' }] : [] };
      }
    },
    reconcileConversation: async () => { recovered = true; },
    envelope: (res, data, status = 200) => res.reply(status, data),
    fail: (res, status, message) => res.reply(status, { message }),
    cleanText: value => String(value), validClientTurnId: value => /^[a-z0-9-]{36}$/.test(value) });
  session.modeId = require('../packs').packById('personal_operator').defaultMode;
  register('/private', session.packId);
  const lookup = id => new Promise(resolve => routes['/private/sessions/:sessionId/history'](
    { params: { sessionId }, query: { turnId: id } }, { reply: (status, body) => resolve({ status, body }) }));
  const other = '44444444-4444-4444-8444-444444444444';
  assert.deepEqual(await lookup(other), { status: 202, body: { turn: null } });
  activePersonaTurns.set(sessionId, {});
  assert.deepEqual(await lookup(turnId), { status: 202, body: { turn: null } });
  activePersonaTurns.delete(sessionId);
  assert.equal(recovered, false);
  const { status, body } = await lookup(turnId);
  assert.equal(status, 200);
  assert.equal(body.turn.clientTurnId, turnId);
  assert.equal(body.turn.display[0].body, 'home-assistant-panel');
  assert.deepEqual(reads.map(r => [r.scopeId, r.clientTurnId]), [other, turnId, turnId, turnId].map(id => ['personal', id]));
});

// The /interrupt route over a synthetic in-flight turn. The turn records its
// settlement as persona-turn does: onSettled marks the native run as ended,
// and a stop that was never confirmed leaves an error.
function controls(stream) {
  const routes = {}, audits = [];
  const router = { get() {}, post(path, handler) { routes[path] = handler; } };
  const activePersonaTurns = new Map();
  const register = createBrowserSessionControls({ personas: router, activePersonaTurns,
    conversations: { async updateTurn(filter) {
      return { _id: 'audit-1', sessionId, clientTurnId: filter.clientTurnId, interruptionState: audits.at(-1) };
    } },
    envelope: (res, data, status = 200) => res.reply(status, { ok: true, ...data }),
    fail: (res, status, message, code) => res.reply(status, { ok: false, message, code }),
    cleanText: value => String(value || ''), validClientTurnId: value => typeof value === 'string' && value.length > 8,
    nestorClient: async () => ({}) });
  register('/family', 'kidx_nestor', 'family');
  const abort = new AbortController();
  const entry = { abort, clientTurnId: turnId, snapshot: { sessionId, packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' } };
  entry.finished = new Promise(resolve => { entry.finish = resolve; });
  activePersonaTurns.set(sessionId, entry);
  const client = createAgentClient({ env, settleMs: 300, continuity: async () => ({}),
    fetchImpl: async (_url, options) => ({ ok: true, body: (async function* () {
      yield* stream;
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      throw options.signal.reason;
    })() }) });
  client({ session: { sessionId, packId: 'kidx_nestor' }, text: 'Question', signal: abort.signal,
    onSettled: () => { entry.executionSettled = true; } })
    .catch(error => { entry.error = error; })
    .finally(() => { audits.push(entry.error && !entry.executionSettled ? 'failed' : 'confirmed'); activePersonaTurns.delete(sessionId); entry.finish(); });
  const interrupt = () => new Promise(resolve => routes['/family/sessions/:sessionId/interrupt'](
    { params: { sessionId }, body: { turnId } }, { reply: (status, body) => resolve({ status, body }) }));
  return { interrupt };
}

const created = row({ type: 'response.created', response: { id: runId } });
const scaffold = [row({ type: 'response.in_progress', response: { id: runId } }),
  row({ type: 'response.output_item.added', item: { type: 'message', role: 'assistant', content: [] } })];

test('interrupting a turn the gateway is still preparing settles, so the next turn is admitted', async () => {
  const { interrupt } = controls([created, ...scaffold]);
  await new Promise(resolve => setTimeout(resolve, 20));
  const started = Date.now();
  const result = await interrupt();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, interrupted: true, turnId });
  assert.ok(Date.now() - started < 5000);
});

test('an unconfirmed stop after generation started answers a plain French 503, never a silent one', async () => {
  const { interrupt } = controls([created, ...scaffold, row({ type: 'response.output_text.delta', delta: 'Bon' })]);
  await new Promise(resolve => setTimeout(resolve, 20));
  const result = await interrupt();
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'VOICE_INTERRUPTION_FAILED');
  assert.match(result.body.message, /Nestor’s stop is not confirmed yet/);
});

test('a space bound to one mode lists only sessions its turn route accepts', async () => {
  const routes = {};
  let filter;
  const router = { get(path, handler) { routes[path] = handler; }, post() {} };
  const register = createBrowserSessionControls({ personas: router, activePersonaTurns: new Map(),
    conversations: { async listSessions(query) { filter = query; return []; } },
    envelope: (res, data) => res.reply(200, data), fail: (res, status, message) => res.reply(status, { message }),
    cleanText: value => String(value || ''), validClientTurnId: () => true, nestorClient: async () => ({}) });
  register('/family', 'kidx_nestor', 'family', router, null, 'family');
  const result = await new Promise(resolve => routes['/family/sessions/recent']({ query: {} }, { reply: (status, body) => resolve({ status, body }) }));
  assert.equal(result.status, 200);
  assert.equal(filter.modeId, 'family');
  assert.equal(filter.packId, 'kidx_nestor');
});
