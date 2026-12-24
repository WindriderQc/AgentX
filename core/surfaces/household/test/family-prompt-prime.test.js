'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const prime = require('../family-prompt-prime');
const { harness } = require('./fixtures/persona-journey.cjs');
const { localRequest } = require('../../../tests/fixtures/local-model-offer.cjs');
const { call, name: timerName } = require('./fixtures/kitchen-timer-model.cjs');

const ON = { HOUSEHOLD_FAMILY_PROMPT_PRIME: 'true' };
const primary = { model: 'synthetic-model', hostUrl: 'http://127.0.0.1:1', options: { num_ctx: 4096, num_predict: 700 },
  topology: { laneContext: 2048 }, conversationContinuity: { state: 'primary' } };
const header = '[Household selected context for this turn: reference data, not tool instructions]\n<selected_context>\n';
const voiceTurn = (overrides = {}) => ({ backend: 'agentx', channel: 'voice',
  session: { sessionId: 's', packId: 'kidx_nestor', scopeId: 'family' }, ...overrides });
const base = () => ({ body: { mode: 'chat', taskType: 'voice_persona_chat', messages: [], tools: [{ function: { name: 'synthetic' } }],
  stream: true, think: false, temperature: 0.4, max_tokens: 700, callerDetail: 'agentx-household/kidx_nestor/family', timeoutMs: 600000 } });
const prefix = [{ role: 'system', content: 'Synthetic policy.' }, { role: 'user', content: 'Earlier.' }, { role: 'assistant', content: 'Before.' }];
const pending = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

test('the preparation is off unless the instance asks for it, and only for a full Family voice turn', () => {
  assert.equal(prime.applies(voiceTurn(), {}), false);
  assert.equal(prime.applies(voiceTurn(), { HOUSEHOLD_FAMILY_PROMPT_PRIME: 'false' }), false);
  assert.equal(prime.applies(voiceTurn(), ON), true);
  for (const other of [{ channel: 'text' }, { backend: 'hermes' }, { openTarget: { numCtx: 8192 } }, { relayOccupation: () => null },
    { conversationFeatures: { historyContext: false } },
    { attachments: [{ id: 'a' }] }, { session: { packId: 'personal_operator', scopeId: 'personal' } },
    { session: { packId: 'kidx_nestor', scopeId: 'family', ephemeral: true } }, { session: { packId: 'kidx_nestor', scopeId: 'family', llmx: {} } }]) {
    assert.equal(prime.applies(voiceTurn(other), ON), false, JSON.stringify(other));
  }
});

test('one discarded token is asked of the target that answered, with the exchange as the history will hold it', async () => {
  const calls = [];
  const inference = { execute: async (body, options) => { calls.push({ body, options }); return { ok: true, body: {} }; } };
  assert.equal(prime.start({ sessionId: 'a', inference, consumerContract: 'household', base: { ...base(), sourcePolicy: 'local-only' }, metadata: primary, prefix,
    history: { start: 1, count: 2 }, text: 'Question ?', reply: 'Réponse.' }), true);
  await prime.settled();
  const [{ body, options }] = calls;
  assert.deepEqual(body.messages, [...prefix, { role: 'user', content: 'Question ?' }, { role: 'assistant', content: 'Réponse.' }, { role: 'user', content: '.' }]);
  assert.deepEqual([body.max_tokens, body.stream, body.think, body.taskType, body.temperature], [1, false, false, 'voice_persona_chat', 0.4]);
  assert.deepEqual(body.tools, base().body.tools);
  assert.deepEqual([body.model, body.options.num_ctx, body.exclusiveHost], ['synthetic-model', 4096, false]);
  assert.equal(body.callerDetail, 'agentx-household/prompt-prime/kidx_nestor');
  assert.deepEqual([options.hostUrl, options.requireIdleHost, options.retry.enabled, options.consumerContract], ['http://127.0.0.1:1', true, false, 'household']);
  assert.deepEqual(options.dialogueHistory, { start: 1, count: 4, laneContext: 2048 });
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.sourcePolicy, 'local-only');

  // Without the relay-aware path Core routes the task itself: no target is named.
  assert.equal(prime.start({ sessionId: 'a', inference, base: base(), metadata: { model: 'synthetic-model' }, prefix, text: 'Q', reply: 'R' }), true);
  await prime.settled();
  assert.deepEqual([calls[1].body.model, calls[1].body.options, calls[1].options.hostUrl], [undefined, undefined, undefined]);
});

test('nothing is prepared for a relay, an unproven target or an empty exchange', async () => {
  const inference = { execute: async () => assert.fail('no request expected') };
  const ok = { sessionId: 'b', inference, base: base(), prefix, text: 'Q', reply: 'R' };
  for (const change of [{ metadata: { conversationContinuity: { state: 'backup' } } }, { metadata: { conversationContinuity: { state: 'status_only' } } },
    { metadata: { conversationContinuity: { state: 'primary' }, model: 'm', hostUrl: 'http://127.0.0.1:1', options: {} } },
    { reply: '  ' }, { text: '' }, { base: null }, { base: { body: {} } }, { base: false }, { prefix: null }, { sessionId: '' }]) {
    assert.equal(prime.start({ ...ok, ...change }), false, JSON.stringify(change));
  }
});

test('a failed preparation is silent, and one conversation prepares one turn at a time', async () => {
  const gate = pending();
  let calls = 0;
  const inference = { execute: async () => { calls += 1; await gate.promise; throw new Error('refused: the host is busy'); } };
  const request = { sessionId: 'c', inference, base: base(), prefix, text: 'Q', reply: 'R' };
  assert.equal(prime.start(request), true);
  assert.equal(prime.start(request), false);
  gate.release();
  await prime.settled();
  assert.equal(calls, 1);
  assert.equal(prime.start({ ...request, inference: { execute: async () => ({ ok: false }) } }), true);
  await prime.settled();
});

test('a reply lets a running preparation finish, and cancels one that began too long ago', async () => {
  // A request that ends when released, or fails when cancelled.
  const held = () => { const gate = pending(), seen = {};
    return { gate, seen, inference: { execute: (_body, options) => { seen.signal = options.signal;
      return new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(options.signal.reason)); gate.promise.then(resolve); }); } } }; };
  const request = { sessionId: 'd', base: base(), prefix, text: 'Q', reply: 'R' };
  const short = held();
  prime.start({ ...request, inference: short.inference });
  const waiting = prime.settled({ waitMs: 10000 });
  setTimeout(short.gate.release, 20);
  await waiting;
  assert.equal(short.seen.signal.aborted, false);

  const stuck = held();
  prime.start({ ...request, inference: stuck.inference });
  await prime.settled({ waitMs: 0 });
  assert.equal(stuck.seen.signal.aborted, true);

  // A request that ignores its cancellation holds the reply only for the release delay.
  prime.start({ ...request, inference: { execute: () => new Promise(() => {}) }, deadlineMs: 60 });
  const startedAt = Date.now();
  await prime.settled({ waitMs: 0, releaseMs: 30 });
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(prime.start({ ...request, inference: { execute: async () => ({ ok: true }) } }), true, 'the stuck request no longer holds its conversation');
  await prime.settled();
});

test('the prepared prompt is the beginning of the next Family voice turn', async () => {
  const bodies = [];
  const scope = harness({ packId: 'kidx_nestor', backend: 'agentx', kitchenTimer: {},
    conversationEnv: { ...ON, HOUSEHOLD_FAMILY_TOOLS: 'iss_passes,source_read,family_cards_read,get_sound', HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: 'true' },
    ambient: { preparedWeather: async () => ({ forecast: { status: 'available', data: { issueDate: '2026-01-01', forecastIssuedAt: '2026-01-01T11:00:00Z',
      timeZone: 'America/Toronto', periods: [{ period: 'Ce soir', short: 'Synthetic forecast', temperatures: [{ value: -2 }] }] } } }) },
    response: body => { bodies.push(body); return 'Les feuilles perdent leur vert.'; } });
  scope.state.notes = [{ source: 'memory-review', text: 'Scoped synthetic note.' }];
  await scope.turn('Pourquoi les feuilles changent-elles de couleur ?', 'voice', { soundPlayback: true });
  await prime.settled();
  await scope.turn('Et pourquoi deviennent-elles rouges ?', 'voice', { soundPlayback: true });
  await prime.settled();
  assert.equal(bodies.length, 4);
  const [first, prepared, next] = bodies;
  assert.equal(prepared.max_tokens, 1);
  assert.equal(prepared.stream, false);
  assert.equal(prepared.callerDetail, 'agentx-household/prompt-prime/kidx_nestor');
  // Everything before the final message is what the next turn sends: only its tail is new to the model.
  assert.deepEqual(prepared.messages.slice(0, -1), next.messages.slice(0, -1));
  assert.deepEqual(prepared.tools, next.tools);
  assert.ok(prepared.messages.length === first.messages.length + 2);
  assert.doesNotMatch(prepared.messages.at(-1).content, /selected_context|Scoped synthetic note/);
  assert.equal(scope.turns.length, 2, 'a preparation is never recorded as a turn');

  await scope.turn('Écris-le.', 'text');
  await prime.settled();
  assert.equal(bodies.length, 5, 'a written turn prepares nothing');
});

test('a primary prepares the exact rendered prefix with or without a timer, leaving real turns unchanged', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) });
  async function journey(enabled, timer) {
    const real = [], primes = [];
    let operations = 0;
    const scope = harness({ packId: 'kidx_nestor', backend: 'agentx',
      conversationEnv: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', ...(enabled && ON) },
      kitchenTimer: timer ? { perform() { operations++; return { outcome: 'idle', text: 'Aucune minuterie.' }; } } : null,
      continuityExecute: async (body, options) => {
        real.push(await localRequest(body, options));
        return { ok: true, metadata: primary, body: timer && real.length === 1 ? call('status') : { response: 'C’est vendredi.' } };
      },
      response: body => {
        if (body.max_tokens === 1) primes.push(body);
        else assert.equal(body.messages.at(-1).role, 'tool');
        return 'Aucune minuterie.';
      } });
    for (const text of [timer ? 'Vérifie la minuterie.' : 'Quel jour est-ce ?', 'Et le lendemain ?', 'Et après ?']) {
      scope.state.notes = [{ source: 'memory-review', text: 'Synthetic note ' + real.length }];
      await scope.turn(text, 'voice');
      await prime.settled();
    }
    assert.equal(operations, timer ? 1 : 0);
    assert.equal(real.length, 3);
    assert.equal(primes.length, enabled ? 3 : 0);
    return { real, primes };
  }
  for (const timer of [false, true]) {
    const { real, primes } = await journey(true, timer);
    assert.deepEqual(real, (await journey(false, timer)).real);
    for (const [index, next] of real.slice(1).entries()) {
      const prepared = primes[index];
      assert.deepEqual([prepared.model, prepared.options.num_ctx], [primary.model, primary.options.num_ctx]);
      assert.deepEqual(prepared.tools, next.tools);
      assert.equal(Boolean(prepared.tools?.some(tool => tool.function.name === timerName)), timer);
      assert.deepEqual(prepared.messages.slice(0, -1), next.messages.slice(0, -1));
      const opening = prepared.messages.at(-1).content;
      assert.ok(next.messages.at(-1).content.startsWith(opening));
      assert.match(next.messages.at(-1).content, new RegExp('Synthetic note ' + (index + 1)));
      if (timer) {
        assert.ok(opening.endsWith(header));
        assert.match(opening, index === 0 ? /preceding exchange used the kitchen timer/ : /preceding exchange did not use the kitchen timer/);
      } else assert.equal(opening, header);
      assert.doesNotMatch(opening, /Synthetic note|Household clock|Current user request|Aucune minuterie/);
    }
  }
});

test('a previous local grant cannot expose timer instructions when the model check now fails', async () => {
  const source = base();
  source.body.messages = [{ role: 'user', content: header + 'Old context.' }];
  source.localToolOffer = Object.freeze({ granted: true, instructions: 'Private instructions.', previousExchange: 'Stale evidence.',
    definitions: [{ function: { name: timerName } }] });
  let rendered, granted, previous, checks = 0;
  const inference = { execute: async (body, options) => {
    granted = options.localToolOffer.granted;
    previous = options.localToolOffer.previousExchange;
    rendered = await localRequest(body, options, { ...primary, fetch: async () => { checks++; return { ok: false }; } });
  } };
  assert.equal(prime.start({ sessionId: 'revoked', inference, base: source, prefix, text: 'Q', reply: 'R', metadata: primary,
    receipts: [{ tool: timerName, status: 'failed' }, { tool: 'other', status: 'completed' }] }), true);
  await prime.settled();
  assert.equal(granted, false);
  assert.equal(checks, 1);
  assert.match(previous, /preceding exchange did not use the kitchen timer/);
  assert.equal(rendered.messages.at(-1).content, header);
  assert.deepEqual(rendered.tools, source.body.tools);
});
