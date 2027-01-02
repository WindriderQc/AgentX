'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { createApprovals, COMMAND_LIMIT } = require('../../../src/services/conversations/hermesApprovals');
const { presentApproval, registerApprovalRoute } = require('../native-approvals');
const { describe } = require('../public/agent-activity');
const { project } = require('../public/nestor-progress');

const env = { HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'synthetic-only' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const REQUEST = { event: 'approval.request', run_id: 'run_synthetic', prompt_id: 'prompt-1', execution_generation: 7, kind: 'approval',
  command: 'docker restart synthetic', description: 'docker restart (service interruption)', choices: ['once', 'deny', 'session', 'always'], timeout_s: 300 };

// One native run whose stream stays open until the request is answered.
function liveRun({ event = REQUEST, streaming = true, respond } = {}) {
  const calls = [], activity = []; let push, stopped = false, done = false;
  const encoder = new TextEncoder();
  const send = value => push.enqueue(encoder.encode('data: ' + JSON.stringify(value) + '\n\n'));
  const finish = () => { done = true; send({ event: 'approval.settled', run_id: 'run_synthetic', prompt_id: event.prompt_id });
    send({ event: 'message.delta', delta: 'Fait.' }); send({ event: 'run.completed' }); push.close(); };
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname; calls.push({ path, body: init.body && JSON.parse(init.body) });
    if (path === '/v1/runs') return Response.json({ run_id: 'run_synthetic' });
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { push = controller; send(event);
      init.signal.addEventListener('abort', () => { try { controller.error(init.signal.reason); } catch { /* already closed */ } }); } }));
    if (path.endsWith('/approval')) { if (respond) return respond(); setImmediate(finish); return Response.json({ status: 'resolved', prompt_id: event.prompt_id }); }
    if (path.endsWith('/stop')) { stopped = true; return Response.json({ status: 'stopping' }); }
    return Response.json(stopped ? { run_id: 'run_synthetic', status: 'cancelled' }
      : { run_id: 'run_synthetic', status: done ? 'completed' : 'waiting_for_approval', completed: done, partial: false, output: 'Fait.' });
  };
  const abort = new AbortController();
  const transport = createHermesTransport({ env, fetchImpl, pollMs: 1, stopMs: 200, persist: async () => {}, archive: async () => {} });
  const run = transport({ backend: 'hermes', turnId: 'synthetic-turn', streaming, channel: 'voice', text: 'Go', history: [],
    session: { sessionId: 'synthetic-session', packId: 'personal_operator', scopeId: 'personal' }, pack: { id: 'personal_operator' },
    signal: abort.signal, onDelta() {}, onActivity: value => activity.push(value) });
  const card = async () => { for (let i = 0; i < 50; i++) { const found = activity.find(row => row.kind === 'approval'); if (found) return found.approval; await tick(); } throw Error('No card'); };
  return { run, calls, activity, card, finish, abort };
}

for (const choice of ['once', 'always', 'deny']) test(`a live turn waits for the person and sends exactly one ${choice}`, async () => {
  const f = liveRun(), card = await f.card();
  assert.deepEqual(card.choices, ['deny', 'once', 'always']);
  assert.equal(card.command, 'docker restart synthetic');
  assert.equal(f.calls.some(call => /\/(stop|approval)$/.test(call.path)), false);
  assert.equal(await card.respond(choice), 'accepted');
  await assert.rejects(card.respond('always'), error => ['HERMES_APPROVAL_ANSWERED', 'HERMES_APPROVAL_CLOSED'].includes(error.code));
  assert.equal((await f.run).text, 'Fait.');
  assert.deepEqual(f.calls.filter(call => call.path.endsWith('/approval')).map(call => call.body),
    [{ request_id: 'prompt-1', execution_generation: 7, choice }]);
  assert.equal(f.calls.some(call => call.path.endsWith('/stop')), false);
  assert.equal(f.activity.at(-1).kind, 'approval_settled');
});

test('Always is refused when the runtime does not offer it', async () => {
  const f = liveRun({ event: { ...REQUEST, choices: ['once', 'deny'] } }), card = await f.card();
  assert.deepEqual(card.choices, ['deny', 'once']);
  await assert.rejects(card.respond('always'), { code: 'HERMES_APPROVAL_CHOICE', statusCode: 400 });
  assert.equal(f.calls.some(call => call.path.endsWith('/approval')), false);
  await card.respond('deny'); await f.run;
});

test('silence sends nothing: the native deadline refuses and the turn continues', async () => {
  const f = liveRun(); const card = await f.card(); f.finish();
  assert.equal((await f.run).text, 'Fait.');
  assert.equal(f.calls.some(call => call.path.endsWith('/approval')), false);
  await assert.rejects(card.respond('once'), { code: 'HERMES_APPROVAL_CLOSED' });
});

test('a lost answer is never sent twice, and a native refusal closes the request', async () => {
  let f = liveRun({ respond: () => { throw new Error('Synthetic lost response'); } }), card = await f.card();
  await assert.rejects(card.respond('once'), { code: 'HERMES_APPROVAL_UNCONFIRMED' });
  await assert.rejects(card.respond('once'), { code: 'HERMES_APPROVAL_ANSWERED' });
  assert.equal(f.calls.filter(call => call.path.endsWith('/approval')).length, 1);
  f.finish(); await f.run;
  f = liveRun({ respond: () => new Response('{}', { status: 409 }) }); card = await f.card();
  assert.equal(await card.respond('once'), 'closed'); f.finish(); await f.run;
});

test('a turn nobody can watch, or a request that cannot be shown, still stops the run', async () => {
  for (const options of [{ streaming: false }, { event: { ...REQUEST, prompt_id: '' } }, { event: { ...REQUEST, command: '', description: '' } }]) {
    const f = liveRun(options);
    await assert.rejects(f.run, { code: 'HERMES_APPROVAL_REQUIRED' });
    assert.equal(f.activity.some(row => row.kind === 'approval'), false);
    assert.equal(f.calls.some(call => call.path.endsWith('/stop')), true);
    assert.equal(f.calls.some(call => call.path.endsWith('/approval')), false);
  }
});

test('interrupting the turn stops the run and withdraws the request', async () => {
  const f = liveRun(), card = await f.card(); f.abort.abort();
  await assert.rejects(f.run);
  assert.equal(f.activity.at(-1).kind, 'approval_settled');
  await assert.rejects(card.respond('always'), { code: 'HERMES_APPROVAL_CLOSED' });
});

test('an incomplete command display offers refusal only, and a replayed request shows once', () => {
  const shown = [], approvals = createApprovals({ submit: async () => ({}), onActivity: row => shown.push(row), now: () => 1000 });
  assert.equal(approvals.receive({ ...REQUEST, command: 'x'.repeat(COMMAND_LIMIT + 1), deadline_at: 61 }), true);
  assert.equal(approvals.receive(REQUEST), true);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].approval.choices, ['deny']);
  assert.equal(shown[0].approval.truncated, true);
  assert.equal(shown[0].approval.remainingMs, 60000);
});

test('only the page holding the live turn can answer it', async () => {
  let handler; const answers = [], events = [], turnId = 'synthetic-turn-0001';
  const entry = { clientTurnId: turnId, snapshot: { packId: 'personal_operator', scopeId: 'personal' }, abort: new AbortController() };
  const turns = new Map([['owner', entry]]);
  registerApprovalRoute({ post: (_path, fn) => { handler = fn; } }, '/private', { activePersonaTurns: turns, packId: 'personal_operator',
    validClientTurnId: value => /^[a-zA-Z0-9-]{16,80}$/.test(value || ''), envelope: (_res, data) => ({ status: 200, data }), fail: (_res, status, message, code) => ({ status, code }) });
  presentApproval((type, data) => events.push(data), entry, { kind: 'approval', agentId: 'hermes',
    approval: { id: 'prompt-1', command: 'synthetic', respond: async choice => { answers.push(choice); return 'accepted'; } } });
  const { token, respond } = events[0].activity.approval;
  assert.ok(token); assert.equal(respond, undefined);
  const post = (body, sessionId = 'owner') => handler({ params: { sessionId }, body: { turnId, approvalId: 'prompt-1', token, choice: 'once', ...body } }, {});
  assert.equal((await post({ token: 'guess' })).status, 403);
  assert.equal((await post({ choice: 'session' })).status, 400);
  assert.equal((await post({ turnId: 'another-turn-00001' })).status, 409);
  assert.equal((await post({}, 'other')).status, 409);
  entry.snapshot.scopeId = 'family'; assert.equal((await post({})).status, 409); entry.snapshot.scopeId = 'personal';
  entry.interrupted = true; assert.equal((await post({})).status, 409); entry.interrupted = false;
  assert.deepEqual(answers, []);
  assert.deepEqual((await post({ choice: 'always' })).data, { approvalId: 'prompt-1', choice: 'always', state: 'accepted' });
  presentApproval((type, data) => events.push(data), entry, { kind: 'approval_settled', approvalId: 'prompt-1' });
  assert.equal((await post({})).status, 409);
  entry.streamClosed = true;
  presentApproval(() => assert.fail('No page can show it'), entry, { kind: 'approval', approval: { id: 'prompt-2', respond: async choice => { answers.push(choice); } } });
  assert.deepEqual(answers, ['always', 'deny']);
});

test('a waiting stream stays alive until the request settles', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const types = [], entry = {};
  presentApproval(type => types.push(type), entry, { kind: 'approval', approval: { id: 'prompt-1', respond: async () => 'accepted' } });
  t.mock.timers.tick(30000); assert.deepEqual(types, ['status', 'keepalive', 'keepalive']);
  presentApproval(type => types.push(type), entry, { kind: 'approval_settled', approvalId: 'prompt-1' });
  t.mock.timers.tick(60000); assert.equal(types.length, 4);
});

test('the voice explains the risk without reading the command, and progress shows the wait', () => {
  const line = describe({ kind: 'approval', agentId: 'hermes', approval: { sequence: 1, description: 'script execution via heredoc', command: 'cat /srv/private/path' } });
  assert.equal(line.spoken, true);
  assert.match(line.text, /accord.*exécute un script.*choisis à l’écran/);
  assert.doesNotMatch(line.text, /srv|heredoc/);
  assert.notEqual(line.text, describe({ kind: 'approval', approval: { sequence: 2, description: 'script execution via heredoc' } }).text);
  const row = kind => project({ turns: [{ id: 'one', browserStartedAt: 0, currentActivity: { kind } }] }, 6000)[0].state;
  assert.equal(row('approval'), 'approval'); assert.equal(row('approval_settled'), 'running');
});

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.textContent = ''; }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  click() { if (!this.disabled) this.onclick?.(); }
  querySelectorAll(tag) { return all(this, tag); }
}
const all = (root, tag) => [root, ...root.children.flatMap(child => all(child, tag))].filter(el => el.tag === tag);
function page(api) {
  let time = 0; const body = new Element('body'), timers = [];
  const context = { document: { body, createElement: tag => new Element(tag) }, setTimeout() {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/conversation-approval'), 'utf8'), context);
  const cards = context.ConversationApproval.create({ api, sessionBase: '/sessions', document: context.document, now: () => time,
    setTimer: fn => timers.push(fn), clearTimer() {} });
  const show = (approval = {}, language = 'fr') => cards.receive({ kind: 'approval', approval: { id: 'p', sequence: 1, token: 't', command: 'docker restart x',
    description: 'docker restart', choices: ['deny', 'once', 'always'], remainingMs: 300000, ...approval } }, { sessionId: 'owner', turnId: 'turn', language });
  return { cards, body, show, at(ms) { time = ms; timers.at(-1)(); }, button: choice => all(body, 'button').find(el => el.dataset.choice === choice) };
}

test('the card names what Always covers and needs a deliberate tap', async () => {
  const sent = []; const p = page(async (url, init) => { sent.push([url, JSON.parse(init.body)]); return { state: 'accepted' }; });
  p.show();
  assert.equal(all(p.body, 'pre')[0].textContent, 'docker restart x');
  assert.ok(all(p.body, 'p').some(el => /toutes les commandes de ce type.*docker restart/.test(el.textContent)));
  assert.equal(p.button('deny').disabled, false); assert.equal(p.button('always').disabled, true);
  p.button('always').onclick(); assert.equal(sent.length, 0);
  p.at(1000); p.button('always').onclick(); p.button('once').onclick(); await tick();
  assert.deepEqual(sent, [['/sessions/owner/approval', { turnId: 'turn', approvalId: 'p', token: 't', choice: 'always' }]]);
  p.cards.receive({ kind: 'approval_settled', approvalId: 'p' }); assert.equal(p.body.children.length, 0);
});

// The WebXR station draws the card elsewhere and answers by pressing its buttons (station-voice.js).
test('the station answers through the card itself: once, this request only, never Always', async () => {
  const sent = []; const p = page(async (_url, init) => { sent.push(JSON.parse(init.body)); return { state: 'accepted' }; });
  const voice = require('../public/station-voice.js').create({ eventTarget: new EventTarget(), documentRef: { getElementById: () => null,
    querySelectorAll: () => all(p.body, 'section') } });
  assert.equal(voice.approval(), null); assert.equal(voice.answer('p', 'once'), false);
  p.show();
  const asked = voice.approval();
  assert.equal(asked.command, 'docker restart x'); assert.equal(asked.token, undefined, 'the one-use token stays in the page');
  assert.equal(asked.choices.map(row => row.choice + ':' + row.ready).join(), 'deny:true,once:false', 'Always is not offered here');
  assert.equal(voice.answer('p', 'once'), false, 'not before the card is armed');
  p.at(1000);
  for (const [id, choice] of [['other', 'once'], ['p', 'always'], ['p', ''], [undefined, 'once']]) assert.equal(voice.answer(id, choice), false);
  assert.deepEqual(sent, []);
  assert.equal(voice.answer('p', 'once'), true); assert.equal(voice.answer('p', 'once'), false); assert.equal(voice.answer('p', 'deny'), false);
  await tick();
  assert.deepEqual(sent.map(row => [row.approvalId, row.choice]), [['p', 'once']]);
  assert.equal(voice.approval().answered, true); assert.match(voice.approval().status, /Réponse reçue/);
  p.cards.receive({ kind: 'approval_settled', approvalId: 'p' }); assert.equal(voice.approval(), null);
});

test('the station cannot answer a request that expired, and can only refuse a cut command', () => {
  const p = page(() => assert.fail('Nothing to send'));
  const voice = require('../public/station-voice.js').create({ eventTarget: new EventTarget(), documentRef: { getElementById: () => null,
    querySelectorAll: () => all(p.body, 'section') } });
  p.show({ truncated: true, choices: ['deny'] }); p.at(1000);
  assert.equal(voice.approval().choices.map(row => row.choice).join(), 'deny'); assert.match(voice.approval().warning, /trop longue/);
  assert.equal(voice.answer('p', 'once'), false);
  p.at(300000); assert.match(voice.approval().status, /attend plus/); assert.equal(voice.answer('p', 'deny'), false);
});

test('the card hides Always when it is not offered, expires, and leaves with its turn', () => {
  const p = page(() => assert.fail('Nothing to send')); p.show({ choices: ['deny', 'once'] }, 'en');
  assert.equal(p.button('always'), undefined);
  assert.ok(!all(p.body, 'p').some(el => /Always allow/.test(el.textContent)));
  p.at(300000); assert.equal(p.button('once').disabled, true); p.button('once').onclick();
  p.cards.clear('other'); assert.equal(p.body.children.length, 1);
  p.cards.clear('turn'); assert.equal(p.body.children.length, 0);
});
