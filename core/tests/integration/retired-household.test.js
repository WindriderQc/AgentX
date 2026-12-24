'use strict';

const { randomUUID } = require('node:crypto');
const request = require('supertest');
const { app } = require('../../src/app');
const { forSurface } = require('../../src/services/surfaceConversationService');
const { createOperator, held } = require('../../scripts/close-retired-household.cjs');
const store = forSurface('household');
const privatePath = '/api/voice-personas/private/sessions', familyPath = '/api/voice-personas/family/sessions';
const personal = { packId: 'personal_operator', scopeId: 'personal', modeId: 'operator' };
const family = { packId: 'kidx_nestor', scopeId: 'family', modeId: 'family' };
const open = (space, extras) => store.createSession({ ...space, sessionId: randomUUID(), agentSessionKey: 'synthetic-key',
  backend: 'openclaw', ...extras });
const record = (session, values = {}) => store.recordTurn({ traceId: randomUUID(), sessionId: session.sessionId,
  packId: session.packId, scopeId: session.scopeId, modeId: session.modeId,
  inputText: 'Synthetic question', replyText: 'Synthetic reply', toolEvidence: { secret: 'internal-only' }, outcome: 'completed', ...values });
const old = { OPENCLAW_GATEWAY_URL: process.env.OPENCLAW_GATEWAY_URL, OPENCLAW_GATEWAY_TOKEN: process.env.OPENCLAW_GATEWAY_TOKEN };
beforeAll(() => { for (const key of Object.keys(old)) delete process.env[key]; });
afterAll(() => { for (const [key, value] of Object.entries(old)) if (value != null) process.env[key] = value; });

test('unconfigured gateway rejects new native sessions before insertion', async () => {
  const before = await store.listSessions({ backend: 'openclaw' });
  const result = await request(app).post(privatePath).send({ ...personal, backend: 'openclaw' }).expect(409);
  expect(result.body.code).toBe('HOUSEHOLD_ENGINE_UNAVAILABLE');
  expect(await store.listSessions({ backend: 'openclaw' })).toEqual(before);
});

test('retired sessions close under a digest with read-only scoped archives and no replay', async () => {
  const empty = await open(personal);
  const a = await open(personal), b = await open(family), active = await open(personal, { backend: 'agentx' });
  const pending = await open(family), uncertain = await open(personal);
  await record(a); await record(b, { replyText: 'Family answer' }); await record(active);
  await record(pending, { outcome: 'pending' });
  await record(uncertain, { interruptionState: 'failed', outcome: 'failed' });
  const who = { sessionId: a.sessionId, ...personal };
  const original = await store.readTurns(who);
  await new Promise(resolve => setTimeout(resolve, 5)); // cutoff is strictly after the last insert
  const before = new Date().toISOString();
  const run = createOperator();
  const plan = await run(before);
  expect(plan.held).toEqual({ turn_state: 2 });
  expect(plan.candidates.map(row => row.sessionId).sort()).toEqual([a, b, empty].map(row => row.sessionId).sort());
  expect(JSON.stringify(plan)).not.toContain('synthetic-key');
  await expect(run(before, 'untrusted')).rejects.toThrow(/plan changed/);
  await expect(createOperator({ env: { OPENCLAW_GATEWAY_URL: 'http://native.invalid' } })(before, plan.sha256)).rejects.toThrow(/unconfigured/);
  const applied = await run(before, plan.sha256);
  expect(applied.closed).toHaveLength(3);
  expect(await store.getSession(who)).toMatchObject({ status: 'closed', backend: 'openclaw', agentSessionKey: 'synthetic-key' });
  expect(await store.readTurns(who)).toEqual(original);
  expect((await run(before)).candidates).toHaveLength(0);
  for (const item of [pending, uncertain, active]) expect((await store.getSession({ sessionId: item.sessionId })).status).toBe('active');
  const recent = (await request(app).get(privatePath + '/recent').expect(200)).body.data.sessions;
  expect(recent.map(row => row.sessionId)).toEqual([active.sessionId]);
  const list = (await request(app).get(privatePath + '/archive').expect(200)).body.data.sessions;
  expect(list.map(row => row.sessionId).sort()).toEqual([a.sessionId, uncertain.sessionId].sort());
  const transcript = await request(app).get(privatePath + '/' + a.sessionId + '/archive').expect(200);
  expect(transcript.body.data.turns).toEqual([{ inputText: 'Synthetic question', replyText: 'Synthetic reply',
    outcome: 'completed', interrupted: false }]);
  expect(transcript.body.data.session.readOnly).toBe(true);
  expect(transcript.headers['cache-control']).toContain('no-store');
  expect(transcript.text).not.toMatch(/internal-only|synthetic-key/);
  const exported = await request(app).get(privatePath + '/' + a.sessionId + '/export').expect(200);
  expect(exported.body.conversation.session).toMatchObject({ status: 'closed', sessionId: a.sessionId });
  expect(exported.body.conversation.messages.map(row => row.content)).toContain('Synthetic reply');
  await request(app).get(familyPath + '/' + a.sessionId + '/archive').expect(404);
  await request(app).get('/api/voice-personas/sessions/' + a.sessionId + '/archive').expect(404);
  await request(app).get('/api/consumers/nestor/v1/llmx/family/sessions/' + a.sessionId + '/archive').expect(404);
  await request(app).get(privatePath + '/' + b.sessionId + '/archive').expect(404);
  await request(app).get(privatePath + '/' + active.sessionId + '/archive').expect(404);
  await request(app).get(familyPath + '/' + b.sessionId + '/archive').expect(200);
  await request(app).get(privatePath + '/' + a.sessionId + '/history').expect(404);
  await request(app).post(privatePath + '/' + a.sessionId + '/turns/text').send({ text: 'Do not start' }).expect(404);
  await request(app).post(privatePath + '/' + uncertain.sessionId + '/turns/text').send({ text: 'Do not start' }).expect(409);
  expect(await store.readTurns(who)).toEqual(original);
});

test('holds nonterminal work, pending delivery and consent and unrelated child packs', () => {
  const session = { ...personal, turnCount: 0 };
  const finished = { state: 'completed', guardian: { state: 'completed' } };
  expect(held(session, [], [{ ...finished, state: 'uncertain' }])).toBe('work_state');
  expect(held(session, [], [{ ...finished, result: { kind: 'answer' }, delivery: { state: 'available' } }])).toBe('delivery');
  expect(held(session, [], [{ ...finished, result: { kind: 'no_work' } }])).toBeNull();
  expect(held({ ...session, screenCaptures: [{ status: 'awaiting_consent' }] }, [], [])).toBe('session_state');
  expect(held(session, [], [{ ...finished, nativeQuestions: { intents: [{ state: 'unknown' }] } }])).toBe('work_state');
  expect(held({ ...family, packId: 'kidx_reader' }, [], [])).toBe('other_space');
});

test('archive pagination breaks ties by session id and rejects cross-space cursors', async () => {
  const date = new Date('2024-01-01T00:00:00Z');
  const entries = await Promise.all(Array.from({ length: 22 }, async (_, i) => {
    const row = await open(family, i === 0 ? { llmx: { schemaVersion: 1 } } : {});
    await record(row);
    return store.updateSession({ sessionId: row.sessionId }, { $set: { lastTurnAt: date, status: 'closed' } });
  }));
  const ids = entries.map(row => row.sessionId);
  const first = (await request(app).get(familyPath + '/archive').expect(200)).body.data;
  expect(first.sessions).toHaveLength(20);
  expect(first.before).toBe(first.sessions.at(-1).sessionId);
  const last = (await request(app).get(familyPath + '/archive').query({ before: first.before }).expect(200)).body.data;
  expect(last.before).toBeNull();
  expect(first.sessions.concat(last.sessions).map(row => row.sessionId).filter(id => ids.includes(id))).toEqual(ids.sort().reverse());
  await request(app).get(privatePath + '/archive').query({ before: first.before }).expect(409);
  await request(app).get('/api/consumers/nestor/v1/llmx/family/sessions/archive').expect(404);
  await request(app).get('/api/consumers/nestor/v1/llmx/sessions/archive').expect(404);
});

test('an undelivered answer remains visible to its owner only and reading does not acknowledge it', async () => {
  const repo = require('../../src/services/conversationWorks/repository').createRepository();
  const { OWNER } = require('../../src/services/conversationWorks/contract');
  const session = await open(personal);
  const turnId = randomUUID();
  await record(session, { traceId: turnId });
  const work = { _id: randomUUID(), owner: OWNER, turnId, sessionId: session.sessionId,
    conversationId: session.conversationId, state: 'completed', guardian: { state: 'completed' }, delivery: { state: 'deferred' } };
  const payloadRef = await repo.payload(work, { kind: 'answer', text: 'Separate owner answer', receiptIds: ['hidden'] });
  await repo.insert({ ...work, result: { kind: 'answer', version: 1, payloadRef } });
  const saved = await repo.get(work._id);
  const response = await request(app).get(privatePath + '/' + session.sessionId + '/archive').expect(200);
  expect(response.body.data.turns[0].answers).toEqual(['Separate owner answer']);
  expect(response.text).not.toMatch(/hidden|payloadRef/);
  await request(app).get(familyPath + '/' + session.sessionId + '/archive').expect(404);
  expect(await repo.get(work._id)).toEqual(saved);
});
