'use strict';

const { randomUUID } = require('node:crypto');
const Conversation = require('../../models/Conversation');
const { forSurface } = require('../../src/services/surfaceConversationService');
const { attributedConversations } = require('../../surfaces/household/turn-attribution');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');

const env = { HOUSEHOLD_OPENCODE_URL: 'http://opencode.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'synthetic',
  HOUSEHOLD_OPENCODE_MODELS: 'local/synthetic' };
const model = { providerID: 'local', id: 'synthetic' };
const packId = 'personal_operator';

function runtime(reply = text => 'Réponse à ' + text) {
  const rows = [], prompts = [];
  let native;
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const path = new URL(url).pathname, body = init.body && JSON.parse(init.body);
    if (path === '/api/model') return Response.json({ data: [{ ...model, enabled: true }] });
    if (path === '/api/session') native = body;
    if (path === '/api/session' || path === '/api/session/' + native?.id) return Response.json({ data: native });
    if (path.endsWith('/message')) return Response.json({ data: rows });
    if (!path.endsWith('/prompt')) throw new Error('Unexpected OpenCode path');
    prompts.push(body.text);
    if (body.text === 'refused') return new Response(null, { status: 422 });
    if (body.text === 'uncertain') return new Response(null, { status: 503 });
    rows.unshift({ id: 'reply-' + prompts.length, type: 'assistant', model, finish: 'stop',
      content: [{ type: 'text', text: reply(body.text) }] }, { type: 'user', ...body });
    if (body.text === 'lost') throw new Error('Response lost after acceptance');
    return Response.json({});
  });
  return { prompts, fetch };
}

function browser(store) {
  const h = harness({ packId, backend: 'opencode', conversationStore: store, conversationEnv: env,
    validClientTurnId: () => true, failContext: () => { throw new Error('Local notes unavailable'); } });
  const submit = async (text, turnId = randomUUID(), extra = {}) => {
    const res = {};
    await h.handle({ params: { sessionId: h.session.sessionId }, body: { text, channel: 'text', turnId, ...extra } }, res, 'private');
    return res.failure || res.payload;
  };
  return { submit, session: h.session };
}

describe('retained personal OpenCode turns', () => {
  const store = attributedConversations(forSurface('household'));
  const sessionId = 'synthetic-session';
  beforeAll(async () => { await Conversation.createCollection(); await Conversation.createIndexes(); });
  afterEach(() => jest.restoreAllMocks());

  test('same identity is scoped, atomic, replayable after another turn and bound to the original input', async () => {
    const { prompts } = runtime();
    const { submit, session } = browser(store);
    await store.createSession(session);
    const id = randomUUID();
    const [first, concurrent] = await Promise.all([submit('first', id), submit('first', id)]);
    expect(first).toMatchObject({ reply: { text: 'Réponse à first' }, continuity: { source: 'opencode' },
      routing: { tier: 'agent' }, knowledge: { used: false, status: 'not-transmitted' },
      phaseEvidence: { selectedBackend: 'opencode', inputChannel: 'text' } });
    expect(concurrent).toMatchObject({ replayed: true, traceId: first.traceId, reply: { text: first.reply.text } });
    expect(await submit('changed', id)).toMatchObject({ status: 409, code: 'CONVERSATION_TURN_CONFLICT' });
    expect(await submit('first', id, { attachmentIds: ['new-file'] })).toMatchObject({ status: 409, code: 'CONVERSATION_TURN_CONFLICT' });
    expect(await submit('another')).toHaveProperty('reply.text', 'Réponse à another');
    expect(await submit('first', id)).toMatchObject({ traceId: first.traceId, audit: first.audit });
    expect(prompts).toEqual(['first', 'another']);
    expect(await store.readTurns({ sessionId })).toHaveLength(2);
  });

  test('spoken answers and lost-reply recovery keep implementation details on screen', async () => {
    const prose = 'Le correctif est prêt. Les tests passent. Les données sont intactes. On continue ?';
    runtime(() => 'Le correctif est prêt.\n```js\nconst screenOnly = true;\n```\nLes tests passent. Les données sont intactes. On continue ?');
    const { session, submit } = browser(store);
    session.sessionId = 'voice-code-session';
    await store.createSession(session);
    const options = { channel: 'voice' };
    const first = await submit('Lis tout le code à haute voix.', randomUUID(), options);
    expect(first.reply.text).toBe(prose);
    expect(first.reply.text).not.toContain('screenOnly');
    expect(JSON.stringify(first.display)).toContain('screenOnly');
    const lost = randomUUID();
    expect(await submit('lost', lost, options)).toHaveProperty('status', 502);
    const replay = await submit('lost', lost, options);
    expect(replay.replayed).toBe(true);
    expect(replay.reply.text).toBe(prose);
    expect(replay.reply.text).not.toContain('screenOnly');
    expect(JSON.stringify(replay.display)).toContain('screenOnly');
  });

  test('two independent handlers racing for the same slot receive one identity and post one prompt', async () => {
    const { prompts } = runtime();
    const a = browser(store), b = browser(store);
    a.session.sessionId = b.session.sessionId = 'concurrent-session';
    await store.createSession(a.session);
    const id = randomUUID();
    const results = await Promise.all([a.submit('racing', id), b.submit('racing', id)]);
    expect(results[0].traceId).toBeTruthy();
    expect(results[1].traceId).toBe(results[0].traceId);
    expect(prompts).toEqual(['racing']);
    expect(await store.readTurns({ sessionId: a.session.sessionId })).toHaveLength(1);
  });

  test('a restart recovers a lost response before admitting a new request, releases refusals and fences unknown outcomes', async () => {
    const { prompts } = runtime();
    const { session, submit } = browser(store);
    session.sessionId = 'restart-session';
    const scope = { sessionId: session.sessionId };
    await store.createSession(session);
    const lostId = randomUUID();
    expect(await submit('lost', lostId)).toHaveProperty('status', 502);
    expect(await store.getTurn({ ...scope, clientTurnId: lostId })).toMatchObject({ outcome: 'pending', inputText: 'lost' });
    const next = browser(store);
    next.session.sessionId = session.sessionId;
    expect(await next.submit('next')).toHaveProperty('reply.text', 'Réponse à next');
    expect(await next.submit('lost', lostId)).toMatchObject({ replayed: true, outcome: 'completed', reply: { text: 'Réponse à lost' } });
    expect(await next.submit('refused')).toHaveProperty('code', 'OPENCODE_HTTP_422');
    expect(await next.submit('after')).toHaveProperty('reply.text', 'Réponse à after');
    expect(await next.submit('uncertain')).toHaveProperty('code', 'OPENCODE_HTTP_503');
    expect(await next.submit('blocked')).toHaveProperty('code', 'OPENCODE_TURN_RUNNING');
    expect(prompts).toEqual(['lost', 'next', 'refused', 'after', 'uncertain']);
    const turns = await store.readTurns(scope);
    expect(turns.map(turn => [turn.inputText, turn.replyText, turn.outcome])).toEqual([
      ['lost', 'Réponse à lost', 'completed'], ['next', 'Réponse à next', 'completed'],
      ['refused', '', 'failed'], ['after', 'Réponse à after', 'completed'], ['uncertain', '', 'pending']]);
    expect(turns[0].toolEvidence).toMatchObject({ recovered: true, authority: 'opencode' });
  });
});
