'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestsCurrentModel, modelReply } = require('../model-turn-facts');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { harness } = require('./fixtures/persona-journey.cjs');

const question = 'Dis-moi sur quel modèle tu tournes en ce moment.';
const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture' };

test('only direct self-model questions qualify, including spoken variants', () => {
  for (const text of [question, 'Nestor, tu vois sur quel modèle maintenant ?', 'Tu roules sur quel modèle présentement ?',
    'Quel modèle utilises-tu ?', 'Quel est le nom de ton modèle actuel ?', 'What model are you running on?', "What's your current model?"]) {
    assert.equal(requestsCurrentModel(text), true, text);
  }
  for (const text of ['Quel modèle utilises-tu pour les photos ?', 'Change ton modèle', 'Lis « quel est ton modèle »',
    'What model are you running and how fast is it?', 'Quel modèle utilise mon équipe ?', 'Oui, c’est le but', 'Sur quel modèle étais-tu hier ?']) {
    assert.equal(requestsCurrentModel(text), false, text);
  }
});

test('typed and spoken questions read the profile and the current route without creating a native run', async () => {
  const calls = [], events = [];
  const hermesClient = createHermesTransport({ env, fetchImpl: async (url, options) => {
    calls.push([new URL(url).pathname, options.method, options.body]);
    return Response.json({ model: 'agentx-primary', provider: 'custom', providers: [{ model: 'unrelated' }] });
  } });
  let selected = 'fixture-small:latest';
  const routing = { getEffectiveSnapshot: async ({ configuredOnly }) => {
    assert.equal(configuredOnly, true);
    return { principalTopology: { model: selected, pinAligned: true, hostUrl: 'http://fixture.local', contextSize: 2048 } };
  } };
  const j = harness({ packId: 'personal_operator', backend: 'hermes', conversationEnv: env, routing, hermesClient });
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  await j.handle({ params: { sessionId: j.session.sessionId }, body: { text: question, channel: 'voice', stream: true } }, res, 'private');
  const answer = events.find(e => e.type === 'done')?.data;
  assert.equal(answer?.routing.source, 'core/model-status', JSON.stringify(res.failure));
  assert.equal(answer.routing.tier, 'deterministic');
  assert.equal(answer.tools.receipts[0].status, 'completed');
  assert.match(answer.reply.text, /fixture-small:latest/);
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.delta).join(''), answer.reply.text);
  assert.equal(j.turns[0].replyText, answer.reply.text);
  selected = 'fixture-updated';
  await j.turn('Quel est ton modèle actuel ?', 'text');
  assert.match(j.turns[0].replyText, /fixture-updated/);
  assert.deepEqual(calls, Array(2).fill(['/api/model/options', 'GET', undefined]));
  assert.equal(j.sent.length, 0);
});

test('explicit providers, unavailable pins and cancellations keep their own meaning', async () => {
  const explicit = await modelReply('Which model are you using?', 'en', undefined, { configuredModel: async () => 'fixture/remote' });
  assert.match(explicit.text, /configured to use fixture\/remote/);
  for (const configuredModel of [async () => 'agentx-primary', async () => '', async () => { throw Error('private detail'); }]) {
    const result = await modelReply(question, 'fr', undefined, { configuredModel }, { getEffectiveSnapshot: async () => ({}) });
    assert.equal(result.tools.receipts[0].status, 'failed');
    assert.doesNotMatch(result.text, /agentx-primary|private detail/);
  }
  const controller = new AbortController();
  await assert.rejects(modelReply(question, 'fr', controller.signal, { configuredModel: async () => { controller.abort(); return 'fixture'; } }), { name: 'AbortError' });
});

test('a host selection requires an unambiguous pinned route', async () => {
  const profile = { configuredModel: async () => 'agentx-host/primary' };
  const target = { hostKey: 'primary', hostUrl: 'http://fixture.local', model: 'fixture-chat', pinAligned: true, contextSize: 2048 };
  const tasks = { daily_operator: target };
  const routing = { getEffectiveSnapshot: async () => ({ tasks }) };
  assert.match((await modelReply(question, 'fr', undefined, profile, routing)).text, /fixture-chat/);
  tasks.other = { ...target, model: 'fixture-other' };
  const unavailable = await modelReply(question, 'fr', undefined, profile, routing);
  assert.equal(unavailable.tools.receipts[0].status, 'failed');
  assert.doesNotMatch(unavailable.text, /fixture|agentx-host/);
});
