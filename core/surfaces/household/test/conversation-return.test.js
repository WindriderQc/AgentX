'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mount } = require('../public/conversation-return');

const session = { sessionId: randomUUID(), scopeId: 'personal', backend: 'hermes' };
const turn = { sessionId: session.sessionId, clientTurnId: randomUUID(), outcome: 'completed', replyText: 'Answer' };
const history = { session, turns: [turn] };
function tab() {
  let value;
  const storage = () => ({
    getItem() { return value; }, setItem(key, data) { value = data; }, removeItem() { value = null; }
  });
  const calls = [], resumed = [];
  function open(overrides = {}) {
    const check = {}, dismiss = {}, status = {};
    const card = { isConnected: true, hidden: true, querySelectorAll: () => [check, dismiss],
      querySelector: selector => selector === '.conversation-resume-preview' ? status : {} };
    const guide = mount({ card, storage, sessionBase: '/sessions', french: () => true, currentId: () => null,
      canSwitch: () => true, transcript: { querySelector: () => null },
      api: async (url, opts) => { calls.push({ url, opts }); return url.includes('?') ? { turn } : history; },
      resumeSession: (...args) => { resumed.push(args); guide.reset(); }, ...overrides });
    return { guide, card, check, dismiss, status };
  }
  return { open, calls, resumed, get raw() { return value; }, set raw(v) { value = v; } };
}

test('keeps just the last saved personal identity, even when an older turn settles late', () => {
  const view = tab(), { guide } = view.open();
  for (const invalid of [{ ...session, ephemeral: true }, { ...session, scopeId: 'family' }, { ...session, sessionId: '../not-valid' }]) {
    guide.begin(invalid, turn.clientTurnId);
    assert.equal(guide.pending(), false);
  }
  const old = guide.begin(session, randomUUID());
  const stalePage = view.open();
  const live = guide.begin({ ...session, text: 'Private prompt', attachments: ['private'] }, turn.clientTurnId);
  guide.received(old, { text: 'previous answer' });
  stalePage.guide.reset();
  assert.equal(guide.pending(), true);
  const saved = JSON.parse(view.raw);
  assert.deepEqual(saved, { sessionId: session.sessionId, turnId: turn.clientTurnId, at: live.at });
  guide.received(live, { awaitingOriginalReply: true });
  assert.equal(guide.pending(), true);
  guide.received(live, { text: 'done' });
  assert.equal(view.raw, null);
  for (const end of ['cancelled', 'failed']) {
    const ref = guide.begin(session, randomUUID());
    guide.received(ref, { awaitingOriginalReply: true, [end]: true });
    assert.equal(view.raw, null);
  }
});

test('ignores expired, corrupt, future and inaccessible storage without preventing normal use', async () => {
  const view = tab(), ref = view.open().guide.begin(session, turn.clientTurnId);
  for (const raw of ['{', 'null', JSON.stringify({ ...ref, at: Date.now() - 86400001 }),
    JSON.stringify({ ...ref, turnId: '../history?turnId=1' }), JSON.stringify({ ...ref, at: Date.now() + 86400000 })]) {
    view.raw = raw;
    assert.equal(view.open().guide.restore(), false);
  }
  const { guide } = view.open({ storage() { throw Error('denied'); } });
  guide.begin(session, turn.clientTurnId);
  assert.equal(guide.pending(), false);
  await guide.offer();
  assert.deepEqual(view.calls.map(row => row.url), ['/sessions/recent?limit=1&preview=true']);
});

test('only an explicit read of the exact receipt and matching history can resume, with voice off', async () => {
  const view = tab();
  view.open().guide.begin(session, turn.clientTurnId);
  const { guide, check } = view.open();
  await guide.offer();
  assert.deepEqual(view.calls, []);
  await check.onclick();
  const url = '/sessions/' + session.sessionId + '/history';
  assert.deepEqual(view.calls.map(row => row.url), [url + '?turnId=' + turn.clientTurnId, url]);
  for (const { opts } of view.calls) {
    assert.equal(opts.method, undefined);
    assert.equal(opts.body, undefined);
    assert.equal(opts.cache, 'no-store');
  }
  assert.deepEqual(view.resumed, [[session, check, { resumeVoice: false, history }]]);
  assert.equal(view.raw, null);
});

test('keeps unknown, mismatched, ephemeral and truncated history out of the conversation', async () => {
  for (const [receipt, record] of [
    [null], [{ ...turn, outcome: 'pending' }], [{ ...turn, sessionId: randomUUID() }], [{ ...turn, clientTurnId: randomUUID() }],
    [turn, { ...history, session: { ...session, ephemeral: true } }], [turn, { ...history, session: { ...session, scopeId: 'family' } }],
    [turn, { ...history, turns: [] }], [turn, { ...history, turns: [{ ...turn, interrupted: true }] }],
    [turn, { ...history, turns: [{ ...turn, outcome: 'failed' }] }]
  ]) {
    const view = tab();
    const { guide, check, dismiss, status } = view.open({ api: async url => url.includes('?') ? { turn: receipt } : record });
    guide.begin(session, turn.clientTurnId);
    guide.restore();
    await check.onclick();
    assert.match(status.textContent, /non confirmé/);
    assert.equal(check.disabled, false);
    assert.equal(view.resumed.length, 0);
    assert.ok(guide.pending());
    dismiss.onclick();
    assert.equal(view.raw, null);
  }
});

test('a new draft, a changed conversation or leaving the page cancels a late result', async () => {
  for (const action of ['draft', 'reset', 'suspend']) {
    const view = tab();
    let ready = true, resolveHistory;
    const { guide, check } = view.open({ canSwitch: () => ready,
      api: async url => url.includes('?') ? { turn } : new Promise(resolve => { resolveHistory = resolve; }) });
    guide.begin(session, turn.clientTurnId);
    guide.restore();
    const pending = check.onclick();
    await new Promise(resolve => setImmediate(resolve));
    if (action === 'draft') ready = false;
    else guide[action]();
    resolveHistory(history);
    await pending;
    assert.deepEqual(view.resumed, []);
    assert.equal(guide.pending(), action !== 'reset');
  }
});
