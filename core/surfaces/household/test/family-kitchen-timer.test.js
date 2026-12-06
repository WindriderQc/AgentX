'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFamilyKitchenTimer } = require('../../../src/services/familyKitchenTimer');
const { familyToolset } = require('../family-tools');
const { forTurn: guardTools } = require('../guardian-read-tools');
const { memoryMongoose } = require('./fixtures/kitchen-timer-memory.cjs');
const { harness } = require('./fixtures/persona-journey.cjs');
const { call, timerModel, name } = require('./fixtures/kitchen-timer-model.cjs');
const packId = 'kidx_nestor';
const makeTimer = now => createFamilyKitchenTimer({ mongoose: memoryMongoose(), now });

test('Core preserves the original deadline, extends once and claims a single alert', async () => {
  let now = 1_000_000;
  const timer = makeTimer(() => now);
  const perform = (action, seconds, requestId) => timer.perform({ action, seconds }, { requestId });
  const started = await perform('start', 120, 'first');
  assert.equal(started.timer.endsAt, 1_120_000);
  now += 15_000;
  assert.equal((await perform('start', 10, 'second')).timer.id, started.timer.id);
  assert.match((await perform('status')).text, /1 minute et 45 secondes/);
  const extend = () => perform('extend', 30, 'extend-one');
  const results = await Promise.all([extend(), extend()]);
  assert.equal(results.filter(result => result.outcome === 'extended').length, 1);
  const active = await timer.read();
  assert.equal(active.id, started.timer.id);
  assert.equal(active.endsAt, 1_150_000);
  now = started.timer.endsAt;
  assert.deepEqual(await timer.claimAlert(active.id), { claimed: false });
  now = active.endsAt;
  const claims = await Promise.all([timer.claimAlert(active.id), timer.claimAlert(active.id)]);
  assert.equal(claims.filter(row => row.claimed).length, 1);
  assert.equal((await perform('start', 120, 'first')).timer.id, active.id);
  const replacement = await perform('start', 15, 'new-start');
  assert.notEqual(replacement.timer.id, active.id);
  assert.equal((await perform('cancel', undefined, 'cancel')).outcome, 'cancelled');
  assert.equal((await timer.read()).state, 'idle');
});

test('old applied and no-op requests cannot alter a replacement timer', async () => {
  let time = 3_000_000;
  const timer = makeTimer(() => time);
  const run = (action, requestId, seconds) => timer.perform({ action, seconds }, { requestId });
  await run('cancel', 'cancel-while-empty');
  const a = await run('start', 'create-a', 60);
  await run('extend', 'extend-a', 30);
  await run('cancel', 'cancel-a');
  const b = await run('start', 'create-b', 120);
  for (const [action, id, seconds] of [['extend', 'extend-a', 30], ['cancel', 'cancel-a'], ['cancel', 'cancel-while-empty']]) {
    assert.equal((await run(action, id, seconds)).outcome, 'unchanged');
    assert.deepEqual(await timer.read(), b.timer);
  }
  time = b.timer.endsAt;
  assert.equal((await run('start', 'create-a', 60)).outcome, 'unchanged');
  assert.equal((await timer.read()).id, b.timer.id);
  assert.equal((await timer.read()).state, 'finished');
  assert.equal(a.timer.id === b.timer.id, false);
});

test('Super Dad commands use the existing household timer with any selected engine', async () => {
  for (const backend of ['hermes', 'openclaw', 'agentx']) {
    const kitchenTimer = makeTimer(() => 1_000_000);
    const owner = harness({ packId: 'personal_operator', backend, kitchenTimer, validClientTurnId: () => true,
      conversationEnv: { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' },
      hermesClient: async () => assert.fail('The local command reached Hermes') });
    const family = harness({ packId, backend: 'agentx', kitchenTimer, response: timerModel });
    const started = await owner.turn('Nestor, pars une minuterie de deux minutes, s’il te plaît.', 'voice');
    assert.match(started.reply.text, /2 minutes/);
    assert.equal(started.tools.receipts[0].outcome, 'started');
    const original = await kitchenTimer.read();
    assert.equal(original.alertPriority.surface, 'personal');
    assert.match((await family.turn('Combien il reste sur la minuterie de la cuisine?', 'text')).reply.text, /2 minutes/);
    const extend = () => owner.turn('Ajoute trente secondes à la minuterie.', 'text', { turnId: 'same-extension' });
    assert.equal((await extend()).tools.receipts[0].outcome, 'extended');
    assert.equal((await extend()).tools.receipts[0].outcome, 'unchanged');
    const active = await kitchenTimer.read();
    assert.equal(active.id, original.id);
    assert.equal(active.endsAt, original.endsAt + 30_000);
    assert.match((await owner.turn('Combien de temps reste-t-il sur la minuterie?', 'text')).reply.text, /2 minutes et 30 secondes/);
    assert.match((await owner.turn('Annule la minuterie.', 'text')).reply.text, /annulée/);
    assert.equal((await kitchenTimer.read()).state, 'idle');
    assert.equal(owner.sent.length, 0);
    assert.equal(owner.turns[0].toolEvidence.authority, 'core.kitchen-timer');
  }
});

test('only explicit standalone Super Dad timer requests change the shared timer', async () => {
  const kitchenTimer = makeTimer(() => 1_000_000);
  const owner = harness({ packId: 'personal_operator', backend: 'agentx', kitchenTimer });
  for (const text of [
    'Il a dit « Mets une minuterie de deux minutes ».', '« Mets une minuterie de deux minutes »',
    'Ne pars pas la minuterie.', 'Lance une minuterie de deux minutes et joue une chanson.',
    'Combien il reste?', 'Mets deux minutes au four.', 'Mets une minuterie de -2 minutes.'
  ]) await owner.turn(text, 'text');
  assert.equal(owner.sent.length, 7);
  assert.equal((await kitchenTimer.read()).state, 'idle');
  const english = await owner.turn('Set a kitchen timer for 1 minute and 30 seconds, please.', 'text', { language: 'en' });
  assert.match(english.reply.text, /1 minute and 30 seconds/);
  assert.equal((await kitchenTimer.read()).durationSeconds, 90);
});

test('Famille inference chooses the operation from the current dialogue, in text or voice', async () => {
  let now = 1_000_000;
  const kitchenTimer = makeTimer(() => now);
  const family = harness({ packId, backend: 'agentx', kitchenTimer, response: timerModel });
  const say = (text, channel = 'voice') => family.turn(text, channel);
  const started = await say('Voudrais-tu mettre le chrono, à peu près le temps de se brosser les dents, deux minutes?');
  assert.match(started.reply.text, /2 minutes/);
  assert.equal(started.tools.receipts[0].outcome, 'started');
  assert.ok(family.sent[0].tools.some(row => row.function.name === name));
  now += 15_000;
  const statusQuestion = 'Combien il reste?';
  const statusCall = family.sent.length;
  assert.match((await say(statusQuestion)).reply.text, /1 minute et 45 secondes/);
  assert.match(family.sent[statusCall].request, /immediately preceding exchange used the kitchen timer/);
  const beforeExtend = (await kitchenTimer.read()).endsAt;
  assert.equal((await say('Donne-nous encore deux minutes')).tools.receipts[0].outcome, 'extended');
  assert.equal((await kitchenTimer.read()).endsAt, beforeExtend + 120_000);
  await say('Parlons de la Station spatiale.');
  const unrelatedCall = family.sent.length;
  const unrelated = await say(statusQuestion);
  assert.match(family.sent[unrelatedCall].request, /immediately preceding exchange did not use the kitchen timer/);
  assert.match(unrelated.reply.text, /ISS/);
  assert.deepEqual(unrelated.tools.receipts, []);
  assert.equal((await kitchenTimer.read()).endsAt, beforeExtend + 120_000);
  const switchedBack = await say('Et sur la minuterie de la cuisine, il reste combien de temps ?');
  assert.equal(switchedBack.tools.receipts[0].outcome, 'status');
  assert.match(switchedBack.reply.text, /3 minutes et 45 secondes/);
  const cancelled = await say('Annule la minuterie', 'text');
  assert.match(cancelled.reply.text, /annulée/);
  assert.equal(cancelled.tools.receipts[0].outcome, 'cancelled');
  await say('Il a dit « Mets deux minutes » sans rien lancer.');
  assert.equal((await kitchenTimer.read()).state, 'idle');
});

test('timer is not a general or Gardien action and malformed or duplicate writes do not execute', async () => {
  const kitchenTimer = makeTimer(() => 1_000_000);
  const env = { HOUSEHOLD_FAMILY_TOOLS: name };
  assert.equal(familyToolset(env), null);
  assert.ok(!guardTools(env, { backend: 'agentx', packId })?.names.includes(name));
  const signal = new AbortController().signal, events = [];
  const tools = familyToolset(env, { onTimer: timer => events.push(timer), toolDeps: {
    kitchenTimer: { service: kitchenTimer, requestId: 'start-turn', language: 'fr', signal } } });
  const send = (action, seconds) => tools.execute(call(action, seconds).message.tool_calls[0]);
  assert.equal((await send('start', -1)).receipt.status, 'failed');
  assert.equal((await kitchenTimer.read()).state, 'idle');
  assert.equal((await send('start', 60)).receipt.outcome, 'started');
  await send('start', 120);
  assert.equal((await kitchenTimer.read()).endsAt, 1_060_000);
  assert.equal(events.length, 1);
});

test('unsupported model tools and occupied principal do not mutate Core', async () => {
  const kitchenTimer = makeTimer(() => 1_000_000);
  const failed = harness({ packId, backend: 'agentx', kitchenTimer,
    response: body => body.tools ? { ok: false, body: { error: 'does not support tools' }, status: 400 } : timerModel(body) });
  const reply = await failed.turn('Mets deux minutes', 'voice');
  assert.match(reply.reply.text, /ne peux pas vérifier/);
  assert.equal(reply.tools.status, 'not_supported');
  assert.equal((await kitchenTimer.read()).state, 'idle');
  const busy = harness({ packId, backend: 'agentx', kitchenTimer,
    conversationEnv: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' },
    continuityExecute: async () => ({ ok: true, body: { response: 'Nestor est occupé. Je ne peux pas lancer la minuterie.' },
      metadata: { model: 'agentx-status', conversationContinuity: { state: 'status_only' } } }) });
  const unavailable = await busy.turn('Mets deux minutes', 'voice');
  assert.match(unavailable.reply.text, /ne peux pas lancer/);
  assert.deepEqual(unavailable.tools.receipts, []);
  assert.equal((await kitchenTimer.read()).state, 'idle');
});
