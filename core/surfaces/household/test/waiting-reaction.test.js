'use strict';

// Waiting reaction of a Family voice turn: the choice (fake vectors, no model),
// its place in the turn, and its place in the browser voice loop.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWaitingReactions, contextNote, mode, ENV } = require('../waiting-reaction');
const shipped = require('../waiting-reactions.json');
const { Conversation } = require('../../../public/js/voice/browser-conversation');
const { normalizeVoiceTimings } = require('../../../src/services/voice/timeline');
const { harness } = require('./fixtures/persona-journey.cjs');

const nextTimer = () => new Promise(resolve => setTimeout(resolve, 10));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };

const CATALOG = { thresholds: { score: 0.6, margin: 0.1 }, categories: [
  { id: 'story', examples: ['raconte une histoire'], reactions: { fr: ['Oh, une histoire.', 'Ah, un récit.'], en: ['Oh, a story.'] } },
  { id: 'weather', examples: ['quel temps fait-il'], reactions: { fr: ['Ah, la météo.'], en: ['Ah, the weather.'] } },
  { id: 'sensitive', examples: ['je suis triste'] }
] };
const AXES = { 'raconte une histoire': [1, 0, 0], 'quel temps fait-il': [0, 1, 0], 'je suis triste': [0, 0, 1] };
const STORY = [0.95, 0.2, 0.1];

// Example phrases sit on their own axis; anything else gets the vector the test names.
function reactions({ heard = {}, fallback = [0.577, 0.577, 0.577], ...options } = {}) {
  const calls = [], clock = { at: 100000 };
  const embed = async (text, embedOptions) => {
    calls.push({ text, ...embedOptions });
    const value = Object.hasOwn(heard, text) ? heard[text] : AXES[text] || fallback;
    return typeof value === 'function' ? value() : value;
  };
  const service = createWaitingReactions({ catalog: CATALOG, embed, model: () => 'embed-a', now: () => clock.at, ...options });
  return { service, calls, clock };
}

test('the feature is off unless the instance names a known mode', () => {
  assert.equal(mode({}), 'off');
  assert.equal(mode({ [ENV]: 'on' }), 'on');
  assert.equal(mode({ [ENV]: ' Observe ' }), 'observe');
  assert.equal(mode({ [ENV]: 'yes' }), 'off');
});

test('no reaction until the example vectors exist, then the nearest clear category answers', async () => {
  const { service, calls } = reactions({ heard: { 'raconte-moi une belle histoire': STORY } });
  const early = await service.classify({ text: 'raconte-moi une belle histoire', sessionId: 's' });
  assert.equal(early.status, 'index_not_ready');
  assert.equal(await service.prepare(), true);
  assert.equal(calls.length, 3, 'one embedding per example phrase, built once');
  const result = await service.classify({ text: 'raconte-moi une belle histoire', sessionId: 's' });
  assert.equal(result.status, 'chosen');
  assert.equal(result.category, 'story');
  assert.equal(result.reaction, 'Oh, une histoire.');
  assert.ok(result.score > 0.9 && result.margin > 0.5);
  assert.equal(calls.at(-1).timeoutMs, 300, 'the live embedding carries the deadline');
  assert.equal(calls.at(-1).model, 'embed-a');
});

test('short words, silent categories and unclear matches stay silent', async () => {
  const { service, calls } = reactions({ heard: {
    'je suis vraiment triste': [0.05, 0.05, 0.99], 'histoire ou météo demain': [0.6, 0.55, 0.2] } });
  await service.prepare();
  const before = calls.length;
  assert.equal((await service.classify({ text: 'oui merci' })).status, 'too_short');
  assert.equal(calls.length, before, 'a short turn costs no embedding');
  const sad = await service.classify({ text: 'je suis vraiment triste' });
  assert.deepEqual([sad.status, sad.category, sad.reaction], ['silent_category', 'sensitive', undefined]);
  const split = await service.classify({ text: 'histoire ou météo demain' });
  assert.deepEqual([split.status, split.reaction], ['no_match', undefined]);
  assert.ok(split.margin < 0.1, 'two close categories are not a match');
  const vague = await service.classify({ text: 'quelque chose de vague' });
  assert.deepEqual([vague.status, vague.reaction], ['no_match', undefined]);
});

test('a late or failed embedding gives no reaction and is not retried', async () => {
  const slow = deferred();
  const { service, calls } = reactions({ deadlineMs: 10, heard: {
    'raconte une longue histoire': () => slow.promise, 'raconte une autre histoire': () => { throw new Error('refused'); } } });
  await service.prepare();
  const before = calls.length;
  const late = await service.classify({ text: 'raconte une longue histoire' });
  assert.equal(late.status, 'deadline');
  assert.ok(late.ms >= 0);
  slow.resolve(STORY);
  assert.equal((await service.classify({ text: 'raconte une autre histoire' })).status, 'embedding_unavailable');
  assert.equal(calls.length, before + 2, 'one attempt each');
});

test('a kept reaction rotates and opens a quiet period; an unkept one changes nothing', async () => {
  const { service, clock } = reactions({ fallback: STORY });
  await service.prepare();
  const ask = () => service.classify({ text: 'raconte-moi une histoire encore', sessionId: 's' });
  const first = await ask();
  assert.equal((await ask()).reaction, first.reaction, 'nothing moves before the turn keeps it');
  service.commit('s', first);
  assert.equal((await ask()).status, 'quiet_period');
  assert.equal((await service.classify({ text: 'raconte-moi une histoire encore', sessionId: 'other' })).status, 'chosen', 'another conversation is not quieted');
  clock.at += 30001;
  const second = await ask();
  assert.equal(second.status, 'chosen');
  assert.notEqual(second.reaction, first.reaction, 'never the same phrase twice in a row');
  service.commit('s', second);
  clock.at += 30001;
  assert.equal((await ask()).reaction, first.reaction);
  assert.equal((await service.classify({ text: 'raconte-moi une histoire encore', sessionId: 'en', language: 'en' })).reaction, 'Oh, a story.');
});

test('a changed embedding model rebuilds the vectors before any new reaction', async () => {
  let name = 'embed-a';
  const { service, calls } = reactions({ fallback: STORY, model: () => name });
  await service.prepare();
  name = 'embed-b';
  assert.equal((await service.classify({ text: 'raconte-moi une histoire encore' })).status, 'index_not_ready');
  assert.equal(await service.prepare(), true);
  assert.deepEqual(calls.slice(-3).map(call => call.model), ['embed-b', 'embed-b', 'embed-b']);
  assert.equal((await service.classify({ text: 'raconte-moi une histoire encore' })).status, 'chosen');
});

test('unavailable example vectors keep the feature silent and are retried later, not at once', async () => {
  let fail = true;
  const { service, calls, clock } = reactions({ fallback: STORY, heard: { 'raconte une histoire': () => { if (fail) throw new Error('down'); return [1, 0, 0]; } } });
  assert.equal(await service.prepare(), false);
  const attempts = calls.length;
  assert.equal((await service.classify({ text: 'raconte-moi une histoire encore' })).status, 'index_not_ready');
  assert.equal(calls.length, attempts, 'no rebuild inside the retry delay');
  fail = false; clock.at += 60001;
  assert.equal(await service.prepare(), true);
});

test('the turn record keeps the decision and its numbers, never the words heard', async () => {
  const { service } = reactions({ fallback: STORY });
  await service.prepare();
  const result = await service.classify({ text: 'raconte-moi une histoire secrète', sessionId: 's' });
  const kept = service.record(result, { mode: 'on', said: true });
  assert.deepEqual(Object.keys(kept).sort(), ['catalog', 'category', 'margin', 'mode', 'model', 'ms', 'reaction', 'score', 'sent', 'status']);
  assert.doesNotMatch(JSON.stringify(kept), /secrète/);
  assert.equal(service.record(null, { mode: 'on', said: false }), null);
  assert.equal(service.record(result, { mode: 'observe', said: false }).sent, false);
});

test('the model is told what was already said, in the turn language', () => {
  assert.match(contextNote('Oh, une histoire.', 'fr'), /« Oh, une histoire\. ».*Ne le répète pas/s);
  assert.match(contextNote('Oh, a story.', 'en'), /"Oh, a story\.".*Do not repeat it/s);
});

test('the shipped list follows its writing rules', () => {
  const claims = /\b(je (?:cherche|regarde|vérifie|m'en occupe|travaille|prépare)|j'aime|j'adore|i love|i like|let me|i'll|i am (?:looking|checking)|i'm (?:looking|checking)|hmm+)\b/i;
  const ids = shipped.categories.map(category => category.id);
  assert.deepEqual(ids, [...new Set(ids)]);
  assert.ok(shipped.thresholds.score > 0 && shipped.thresholds.margin > 0);
  for (const category of shipped.categories) {
    assert.ok(category.examples.length >= 12, `${category.id} has enough example phrases`);
    if (['sensitive', 'action', 'none'].includes(category.id)) { assert.equal(category.reactions, undefined, `${category.id} stays silent`); continue; }
    for (const language of ['fr', 'en']) {
      const phrases = category.reactions[language];
      assert.ok(phrases.length >= 6, `${category.id}/${language} has enough reactions`);
      assert.equal(new Set(phrases).size, phrases.length);
      for (const phrase of phrases) {
        assert.ok(phrase.length <= 40, `"${phrase}" is short`);
        assert.doesNotMatch(phrase, claims, `"${phrase}" reports no work and no feeling`);
        assert.doesNotMatch(phrase, /[!?…]/, `"${phrase}" is plain`);
      }
    }
  }
});

// --- in the turn

function streamedTurn(h, text, body = {}) {
  const events = [];
  const res = { on() {}, removeListener() {}, set() {}, status() { return this; }, write(line) { events.push(...line.trim().split('\n').filter(Boolean).map(JSON.parse)); }, end() {}, writableEnded: false, headersSent: false };
  return h.handle({ params: { sessionId: h.session.sessionId }, body: { text, channel: 'voice', stream: true, ...body } }, res, h.pack.childSafe ? 'child' : 'private')
    .then(() => { assert.equal(res.failure, undefined, JSON.stringify(res.failure)); return events; });
}

async function family(env, options = {}) {
  const { service, calls } = reactions({ fallback: STORY });
  await service.prepare();
  const built = calls.length;
  const h = harness({ packId: 'kidx_nestor', backend: 'agentx', conversationEnv: env, waitingReactions: service, ...options });
  return { h, live: () => calls.slice(built) };
}

test('an ordinary Family voice turn sends its reaction before the reply, tells the model and keeps the decision', async () => {
  const { h } = await family({ [ENV]: 'on' });
  const events = await streamedTurn(h, 'Raconte-moi une histoire de dragon.');
  const types = events.map(event => event.type);
  const reaction = events.find(event => event.type === 'reaction');
  assert.deepEqual(reaction, { type: 'reaction', text: 'Oh, une histoire.', category: 'story' });
  assert.ok(types.indexOf('reaction') < types.indexOf('delta'), `the reaction precedes the reply text: ${types}`);
  assert.match(h.sent[0].request, /a déjà dit à voix haute pour toi : « Oh, une histoire\. »/);
  assert.doesNotMatch(h.sent[0].prefix, /Oh, une histoire/, 'the stable prefix is untouched');
  const kept = h.turns[0].waitingReaction;
  assert.deepEqual([kept.mode, kept.status, kept.category, kept.reaction, kept.sent], ['on', 'chosen', 'story', 'Oh, une histoire.', true]);
  assert.doesNotMatch(JSON.stringify(kept), /dragon/);
});

test('observe mode records the decision and says nothing', async () => {
  const { h } = await family({ [ENV]: 'observe' });
  const events = await streamedTurn(h, 'Raconte-moi une histoire de dragon.');
  assert.equal(events.some(event => event.type === 'reaction'), false);
  assert.doesNotMatch(h.sent[0].request, /déjà dit à voix haute/);
  assert.deepEqual([h.turns[0].waitingReaction.status, h.turns[0].waitingReaction.sent], ['chosen', false]);
});

test('a browser voice turn accepted under its own id still gets its reaction decision', async () => {
  // The browser names every turn, so Core accepts it before replying. That intake is
  // not a handoff: the turn is still an ordinary Family voice reply.
  for (const env of [{ HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' }, { HOUSEHOLD_FAMILY_TOOLS: 'get_sound' }]) {
    const { h } = await family({ [ENV]: 'observe', ...env }, { validClientTurnId: () => true });
    const events = await streamedTurn(h, 'Raconte-moi une histoire de dragon.', { turnId: '11111111-1111-4111-8111-111111111111' });
    assert.equal(events.some(event => event.type === 'reaction'), false);
    assert.equal(h.turns[0].clientTurnId, '11111111-1111-4111-8111-111111111111', JSON.stringify(env));
    assert.deepEqual([h.turns[0].waitingReaction?.status, h.turns[0].waitingReaction?.sent], ['chosen', false], JSON.stringify(env));
  }
});

test('turns outside an ordinary Family voice reply never ask for a reaction', async () => {
  const off = await family({});
  await streamedTurn(off.h, 'Raconte-moi une histoire de dragon.');
  assert.deepEqual(off.live(), [], 'off by default');
  assert.equal(off.h.turns[0].waitingReaction, undefined);

  const typed = await family({ [ENV]: 'on' });
  await streamedTurn(typed.h, 'Raconte-moi une histoire de dragon.', { channel: 'text' });
  assert.deepEqual(typed.live(), [], 'a typed turn');

  const privatePhoto = await family({ [ENV]: 'on' });
  await streamedTurn(privatePhoto.h, 'Montre-moi nos photos de triangle.');
  await streamedTurn(privatePhoto.h, 'Please show me a picture of the beach in our photos.');
  assert.deepEqual(privatePhoto.live(), [], 'private photo turns never send the subject to the reaction classifier');
  assert.deepEqual(privatePhoto.h.sent, []);

  const flagged = await family({ [ENV]: 'on' });
  const events = await streamedTurn(flagged.h, 'Je suis triste, raconte-moi une histoire.');
  assert.deepEqual(flagged.live(), [], 'a turn the Family safety check flags');
  assert.equal(events.some(event => event.type === 'reaction'), false);

  const { service, calls } = reactions({ fallback: STORY });
  await service.prepare();
  const built = calls.length;
  const personal = harness({ packId: 'personal_operator', backend: 'agentx', conversationEnv: { [ENV]: 'on' }, waitingReactions: service });
  await streamedTurn(personal, 'Raconte-moi une histoire de dragon.');
  assert.equal(calls.length, built, 'another space');
});

// --- in the browser voice loop

function loop(overrides = {}) {
  const clock = { at: 1000 }, sent = [], played = [];
  let utterance;
  const audio = { listen(callback) { utterance = callback; }, quiet() {}, close() {}, async play(bytes) { played.push(bytes); } };
  const io = { now: () => clock.at, holdingDelayMs: null, wakeAckDelayMs: 0,
    async openAudio() { return audio; }, async createSession() { return { sessionId: 'family-1' }; },
    async transcribe() { return 'Raconte une histoire'; },
    async synthesize(reply) { return reply.text; }, message() {},
    async timings(session, turnId, timings) { sent.push(timings); return { turnId }; },
    ...overrides };
  const conversation = new Conversation(io, () => {});
  return { conversation, clock, sent, played, say: () => utterance(new Blob(['sample'])) };
}

test('the reaction is heard before the reply and is not the reply’s first audio', async () => {
  const slow = deferred(), shown = [];
  const h = loop({ async turn(_session, _text, _signal, _delta, options) {
    options.onReaction('Oh, une histoire.', () => shown.push('line'));
    options.onReaction('Ah, un récit.', () => shown.push('second'));
    return slow.promise;
  } });
  await h.conversation.start({ language: 'fr' }); const exchange = h.say();
  await nextTimer();
  assert.deepEqual(h.played, ['Oh, une histoire.'], 'one reaction per turn');
  assert.deepEqual(shown, ['line'], 'its line appears once it is said');
  h.clock.at += 6000; slow.resolve({ text: 'Il était une fois.' }); await exchange;
  const timings = h.sent[0];
  assert.ok(timings.holdingPhrase <= timings.holdingEnd && timings.holdingEnd < timings.firstDelta);
  assert.ok(timings.firstAudio >= timings.firstDelta, 'first audio still names the reply');
  assert.ok(normalizeVoiceTimings(timings).holdingEnd >= 0, 'Core keeps the new mark');
  assert.equal(h.played.at(-1), 'Il était une fois.');
  h.conversation.stop();
});

test('reply text that is already there, or a service notice, takes the place of the reaction', async () => {
  const shown = [];
  const fast = loop({ async turn(_session, _text, _signal, delta, options) {
    delta('Il était une fois. '); options.onReaction('Oh, une histoire.', () => shown.push('late'));
    return { text: 'Il était une fois.' };
  } });
  await fast.conversation.start({ language: 'fr' }); await fast.say();
  assert.deepEqual(fast.played, ['Il était une fois.']);
  assert.equal(fast.sent[0].holdingPhrase, undefined);

  const slow = deferred(), gate = deferred();
  const busy = loop({
    async synthesize(reply) { if (reply.text === 'Oh, une histoire.') await gate.promise; return reply.text; },
    async turn(_session, _text, _signal, _delta, options) {
      options.onReaction('Oh, une histoire.', () => shown.push('replaced'));
      options.onNotice('Un instant, le moteur est occupé.');
      options.onReaction('Ah, un récit.', () => shown.push('after notice'));
      return slow.promise;
    } });
  await busy.conversation.start({ language: 'fr' }); const exchange = busy.say();
  await nextTimer(); gate.resolve(); await nextTimer();
  assert.deepEqual(busy.played, ['Un instant, le moteur est occupé.']);
  slow.resolve({ text: 'Voici.' }); await exchange;
  assert.deepEqual(shown, []);
  fast.conversation.stop(); busy.conversation.stop();
});

test('vectors refused while Core starts are asked again without waiting for a turn', async () => {
  const catalog = { version: 1, thresholds: { score: 0.5, margin: 0.05 }, categories: [
    { id: 'story', examples: ['raconte une histoire'], reactions: { fr: ['Oh, une histoire.'], en: ['Oh, a story.'] } },
    { id: 'none', examples: ['bonjour'] }] };
  let calls = 0, clock = 0;
  const embed = async text => { calls += 1; if (calls === 1) throw new Error('connect ECONNREFUSED'); return text.includes('histoire') ? [1, 0] : [0, 1]; };
  const reactions = createWaitingReactions({ catalog, embed, model: () => 'm', now: () => clock, retryMs: 20, logger: null });
  assert.equal(await reactions.prepare(), false);
  clock = 25;
  await new Promise(resolve => setTimeout(resolve, 60));
  const result = await reactions.classify({ text: 'raconte moi une histoire', language: 'fr', sessionId: 's' });
  assert.equal(result.status, 'chosen');
  assert.equal(result.category, 'story');
});
