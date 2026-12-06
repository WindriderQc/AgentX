'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createContextualIllustrator } = require('../../../src/services/conversations/contextualIllustrator');
const { harness } = require('./fixtures/persona-journey.cjs');

const session = { sessionId: 'synthetic' };
const lighthouse = { decision: 'render', topic: 'red_lighthouse', scene: 'A red lighthouse in the fog above dark waves.' };
const greenhouse = { decision: 'render', topic: 'greenhouse', scene: 'A butterfly on a wet fern in a sunny greenhouse.' };
const keep = { decision: 'keep', topic: 'red_lighthouse', scene: '' };
const row = (number, topic = 'lighthouse') => ({ traceId: 'turn-' + number, origin: 'human',
  inputText: 'Question ' + number + ' about the ' + topic, replyText: 'Reply ' + number + ' about the ' + topic });
const windowAt = (number, topic) => Array.from({ length: number }, (_, i) => row(number - i, number - i >= 8 ? topic : 'lighthouse'));
const decisionJSON = value => JSON.stringify(value);
const sameScopeBlock = (scene, traceId) => ({ presentation: 'illustration', body: scene, operation: { id: traceId } });
const finished = { state: 'completed', runtimeRestored: true, artifact: { sha256: 'hash' } };

function fixture({ decisions = [], inspect = async () => finished, choose, start = 100000 } = {}) {
  let clock = start, rows = [];
  const values = { prompt: 'Fixed scene instructions', intervalSeconds: 60, size: '768x768', turns: 6 };
  const requests = [], renders = [];
  const illustrator = createContextualIllustrator({
    settings: { read: async () => ({ values: { ...values } }) }, now: () => clock,
    listTurns: async () => rows,
    choose: async (messages, traceId) => {
      requests.push({ messages, traceId, context: JSON.parse(messages[1].content) });
      return choose ? choose(messages) : decisionJSON(decisions.shift());
    },
    inspect,
    render: async (_session, traceId, scene, config, signal) => {
      assert.equal(signal.aborted, false);
      renders.push({ traceId, scene, config });
      return sameScopeBlock(scene, traceId);
    }
  });
  return { illustrator, requests, renders, values,
    at: (number, topic) => { rows = windowAt(number, topic); illustrator.begin(session, 'turn-' + number)(rows[0]); },
    advance: seconds => { clock += seconds * 1000; } };
}

test('three sliding windows share the prompt and keep the image until a change of subject', async t => {
  const f = fixture({ decisions: [lighthouse, keep, greenhouse] });
  t.after(() => f.illustrator.close());
  f.at(5); await f.illustrator.flush(); assert.equal(f.requests.length, 0);
  f.at(6); await f.illustrator.flush();
  assert.deepEqual(f.requests[0].context.turns.map(turn => turn.turn), [1, 2, 3, 4, 5, 6]);
  assert.equal(f.illustrator.read('synthetic', 'turn-6').body, lighthouse.scene);
  f.at(7); await f.illustrator.flush();
  assert.equal(f.requests.length, 1, 'no early sample');
  f.advance(60); await f.illustrator.flush();
  assert.equal(f.renders.length, 1, 'keep does not submit a render');
  assert.equal(f.requests[1].context.previousTopic, 'red_lighthouse');
  assert.equal(f.illustrator.read('synthetic', 'turn-7').body, lighthouse.scene);
  f.at(8, 'greenhouse'); f.at(9, 'greenhouse'); f.advance(60); await f.illustrator.flush();
  assert.equal(f.requests[2].context.turns[0].user, 'Question 4 about the lighthouse');
  assert.equal(f.requests[2].context.turns[5].user, 'Question 9 about the greenhouse');
  assert.equal(new Set(f.requests.map(request => request.messages[0].content)).size, 1);
  assert.deepEqual(f.renders.map(item => item.traceId), ['turn-6', 'turn-9']);
  assert.equal(f.illustrator.read('synthetic', 'turn-6'), undefined);
  assert.equal(f.illustrator.read('synthetic', 'turn-9').body, greenhouse.scene);
});

test('the latest settings are used after a save and an unresolved native image keeps the next render fenced', async t => {
  let imageState = 'generating';
  const f = fixture({ decisions: [lighthouse, greenhouse], inspect: async () => ({ ...finished, state: imageState }) });
  t.after(() => f.illustrator.close());
  f.at(6); await f.illustrator.flush();
  f.values.prompt = 'A revised fixed prompt';
  f.values.size = '1024x1024';
  f.values.intervalSeconds = 30;
  f.values.turns = 8;
  f.at(10, 'greenhouse'); f.illustrator.reconfigure(); f.advance(30); await f.illustrator.flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.illustrator.read('synthetic', 'turn-10').body, lighthouse.scene);
  imageState = 'completed';
  f.advance(10); await f.illustrator.flush();
  assert.match(f.requests.at(-1).messages[0].content, /^A revised fixed prompt/);
  assert.equal(f.requests.at(-1).context.turns.length, 8);
  assert.equal(f.requests.at(-1).context.previousTopic, null);
  assert.equal(f.renders.at(-1).config.size, '1024x1024');
});

test('disabling the companion discards a pending decision before it can request a render', async t => {
  let started, finish;
  const first = new Promise(resolve => { started = resolve; });
  const decision = new Promise(resolve => { finish = resolve; });
  const f = fixture({ choose: async () => { started(); return decision; } });
  t.after(() => f.illustrator.close());
  f.at(6);
  const flush = f.illustrator.flush();
  await first;
  f.illustrator.drop('synthetic', 'turn-6');
  finish(decisionJSON(lighthouse));
  await flush;
  assert.deepEqual(f.renders, []);
  assert.equal(f.illustrator.read('synthetic', 'turn-6'), undefined);
});

test('a completed SuperDad turn hands off the committed audit separately from the Hermes request', async () => {
  const observations = [], requests = [];
  const presentationCompanion = {
    begin: ({ enabled }) => enabled ? { append() {}, finish() {}, committed: audit => observations.push(audit) } : null,
    contextFor: () => ''
  };
  const fixture = harness({ packId: 'personal_operator', backend: 'hermes', presentationCompanion,
    conversationEnv: { HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'synthetic-only' },
    hermesClient: async input => {
      requests.push(input);
      return { text: 'A lighthouse above the waves.', metadata: {}, tools: { status: 'observed', receipts: [] } };
    } });
  await fixture.turn('Describe the coast.', 'text', { presentationCompanion: true });
  assert.equal(observations.length, 1);
  assert.equal(observations[0].traceId, fixture.turns[0].traceId);
  assert.equal(observations[0].replyText, 'A lighthouse above the waves.');
  assert.doesNotMatch(requests[0].hermesInstructions, /source="scene"|Tu prépares les images contextuelles/i);
  await fixture.turn('Now describe the rocks.', 'text', { presentationCompanion: false });
  assert.equal(observations.length, 1);
});
