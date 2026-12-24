'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Endpoint, SpeculativeRecognition } = require('../../../public/js/voice/voice-capture');
const { Conversation } = require('../../../public/js/voice/browser-conversation');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
const block = voiced => new Float32Array(100).fill(voiced ? .1 : 0);

test('rolling snapshots reuse only a prefix covering the final detected speech', () => {
  const e = new Endpoint(1000); e.progressive = true; e.earlySilenceMs = 500;
  for (let i = 0; i < 20; i++) e.push(block(true));
  const first = e.drain().find(x => x.type === 'early');
  assert.equal(first.samples.length, 2000); assert.equal(first.progressive, true);
  for (let i = 0; i < 10; i++) e.push(block(false));
  assert.equal(e.completedEarlyId, first.id);
  assert.equal(e.drain().filter(x => x.type === 'early').length, 0, 'silence alone needs no redundant decode');
  for (let i = 0; i < 20; i++) e.push(block(true));
  const old = e.drain().find(x => x.type === 'early');
  e.push(block(true)); assert.equal(e.drain()[0].id, old.id);
  for (let i = 0; i < 5; i++) e.push(block(false));
  const final = e.drain().find(x => x.type === 'early');
  assert.notEqual(final.id, old.id); assert.equal(final.samples.length, 2600);
  for (let i = 0; i < 5; i++) e.push(block(false));
  assert.equal(e.completedEarlyId, final.id);
});

test('long speech bounds rolling work and retains every sample for final recognition', () => {
  const e = new Endpoint(1000); e.progressive = true; e.earlySilenceMs = 500;
  let snapshots = 0;
  for (let i = 0; i < 300; i++) { e.push(block(true)); snapshots += e.drain().filter(x => x.type === 'early').length; }
  assert.equal(snapshots, 7);
  for (let i = 0; i < 5; i++) e.push(block(false));
  const final = e.drain().find(x => x.type === 'early'); assert.equal(final.samples.length, 30500);
  let complete; for (let i = 0; i < 5; i++) complete = e.push(block(false));
  assert.equal(complete.length, 31000); assert.equal(e.completedEarlyId, final.id);
});

test('repeated short pauses cannot keep uploading a growing prefix, even with a free decoder', () => {
  for (const standby of [true, false]) {
    const e = Object.assign(new Endpoint(1000), { progressive: true, earlySilenceMs: 200, standby });
    const offers = [];
    for (let i = 0; i < 3000; i++) {
      assert.equal(e.push(block(i % 30 < 27)), null);
      for (const event of e.drain()) if (event.type === 'early') offers.push(event.samples.length);
    }
    assert.equal(offers[0], 2000, 'the first rolling recognition is still prompt');
    assert.equal(offers[1], 2900, 'a 200 ms pause still starts recognition');
    assert.ok(offers.length <= (standby ? 2 : 8), String(offers.length));
    assert.ok(offers.filter(length => length > 15000).length <= 1);
    assert.ok(offers.every(length => length <= 45000));
    assert.equal(e.push(block(true)), null);
    let complete;
    for (let i = 0; i < 10; i++) complete = e.push(block(false));
    assert.equal(complete.length, 301100);
    assert.ok(complete[300099] > 0, 'speech after the budget remains in the recording');
    assert.equal(e.completedEarlyId, null, 'resumed speech requires the full recording');
    e.drain();
    e.push(block(true)); e.push(block(false)); e.push(block(false));
    assert.equal(e.drain()[0].samples.length, 300, 'a new utterance gets its own budget');
  }
});

test('only one long pause can speculate and very long captures wait for the actual endpoint', () => {
  for (const seconds of [20, 60]) {
    const e = Object.assign(new Endpoint(1000), { earlySilenceMs: 500 });
    for (let i = 0; i < seconds * 10; i++) e.push(block(true));
    for (let i = 0; i < 5; i++) e.push(block(false));
    assert.equal(e.drain().length, seconds === 20 ? 1 : 0);
    e.push(block(true));
    let clip;
    for (let i = 0; i < 10; i++) clip = e.push(block(false));
    assert.ok(!e.drain().some(event => event.type === 'early'));
    assert.equal(clip.length, seconds * 1000 + 1600);
    assert.equal(e.completedEarlyId, null);
  }
});

test('one speculative request runs while only the latest waiting audio is retained', async () => {
  const calls = [], signals = [], gates = [];
  const scheduler = new SpeculativeRecognition((blob, language, signal) => {
    calls.push([blob.size, language]); signals.push(signal); const gate = deferred(); gates.push(gate); return gate.promise;
  });
  const lifetime = new AbortController();
  const one = scheduler.offer(new Blob(['1']), 'fr', lifetime.signal, { id: 1 });
  const two = scheduler.offer(new Blob(['22']), 'fr', lifetime.signal, { id: 2 });
  const three = scheduler.offer(new Blob(['333']), 'fr', lifetime.signal, { id: 3 });
  assert.equal(calls.length, 1); assert.equal(signals[0].aborted, false);
  assert.equal(await one.result, null); assert.equal(await two.result, null);
  gates[0].resolve({ text: 'stale' }); await tick();
  assert.deepEqual(calls, [[1, 'fr'], [3, 'fr']]);
  gates[1].resolve({ text: 'complete final prefix' });
  assert.deepEqual(await three.result, { value: { text: 'complete final prefix' } }); lifetime.abort();
});

test('resumed speech invalidates coverage, and End cancels active and waiting work', async () => {
  const first = deferred(), signals = [];
  const scheduler = new SpeculativeRecognition((_blob, _language, signal) => { signals.push(signal); return first.promise; });
  const lifetime = new AbortController();
  const a = scheduler.offer(new Blob(['a']), 'fr', lifetime.signal, { id: 1 });
  scheduler.invalidate(1); assert.equal(await a.result, null);
  scheduler.offer(new Blob(['b']), 'fr', lifetime.signal, { id: 2 });
  lifetime.abort(); assert.equal(signals[0].aborted, true);
  first.resolve({ text: 'obsolete' }); await tick(); assert.equal(signals.length, 1);
});

test('declined or failed speculation is optional', async () => {
  for (const transcribe of [() => null, () => { throw Error('busy'); }, () => Promise.reject(Error('busy'))]) {
    const scheduler = new SpeculativeRecognition(transcribe), lifetime = new AbortController();
    assert.equal(await scheduler.offer(new Blob(['sound']), 'fr', lifetime.signal, { id: 1 }).result, null); lifetime.abort();
  }
});

test('only a final covered transcript becomes a conversation request', async () => {
  let listening, calls = 0, regular = 0; const gates = [], words = [], receipts = [];
  const audio = { listen(_utterance, _speech, options) { listening = options; }, quiet() {}, close() {}, async play() {} };
  const c = new Conversation({ openAudio: async () => audio, createSession: async () => ({}),
    transcribeEarly: () => { calls++; const gate = deferred(); gates.push(gate); return gate.promise; },
    transcribe: async () => { regular++; return { text: 'whole clip' }; },
    turn: async (_session, text) => { words.push(text); return { text: 'Reçu.' }; },
    synthesize: async () => new ArrayBuffer(1), message() {}, timings: async (_s, _id, values) => receipts.push(values) });
  await c.start({ language: 'fr' }); assert.equal(listening.progressive, true);
  const epoch = c.epoch;
  listening.onEarly(new Blob(['first']), { id: 1, progressive: true }); listening.onEarlyCancel(1);
  listening.onEarly(new Blob(['final']), { id: 2, progressive: true });
  assert.equal(calls, 1); assert.deepEqual(words, []);
  const exchange = c.exchange(new Blob(['whole']), epoch, { earlyId: 2 });
  gates[0].resolve({ text: 'never submit' }); await tick(); assert.deepEqual(words, []); assert.equal(calls, 2);
  gates[1].resolve({ text: 'final words', recognitionId: '19b98eab-7a12-4a31-8d40-8802ec82da11' });
  await exchange; assert.deepEqual(words, ['final words']); assert.equal(regular, 0);
  assert.equal(receipts.at(-1).recognition.mode, 'progressive'); c.stop();
});

test('short repeated impacts above the microphone threshold cannot indefinitely postpone the final transcript', () => {
  for (const rate of [16000, 44100, 48000]) {
    const e = new Endpoint(rate);
    e.progressive = true; e.earlySilenceMs = 200;
    const quiet = new Float32Array(1024), impact = new Float32Array(1024).fill(.04);
    const frames = seconds => Math.ceil(rate * seconds / 1024);
    for (let i = 0; i < frames(.8); ++i) e.push(impact);
    let clip;
    for (let i = 1; i <= frames(10) && !clip; ++i) {
      clip = e.push(i % frames(.32) === 0 ? impact : quiet);
    }
    assert.ok(clip, 'a single noisy frame every 320ms used to keep this utterance open');
    const tail = (clip.length - frames(.8) * 1024) / rate;
    assert.ok(tail >= 1 && tail <= 1.35, String(tail));
    assert.equal(e.completedBoundary.reason, 'transient_tail_limit');
    assert.ok(e.completedBoundary.sinceSustainedMs >= 1000);
    const events = e.drain();
    assert.ok(events.some(event => event.type === 'resumed'));
    if (e.completedEarlyId != null) {
      const saved = events.find(event => event.type === 'early' && event.id === e.completedEarlyId);
      assert.ok(clip.slice(saved.samples.length).every(value => value === 0), 'no stale partial recognition');
    }
  }
});

test('the last word can start across the deadline and invalidates a stale speculative result', () => {
  const e = new Endpoint(1000);
  e.progressive = true; e.earlySilenceMs = 200;
  const voice = new Float32Array(20).fill(.04), quiet = new Float32Array(20);
  for (let i = 0; i < 25; ++i) e.push(voice);
  for (let i = 0; i < 49; ++i) assert.equal(e.push(quiet), null);
  const [first] = e.drain();
  for (let i = 0; i < 7; ++i) assert.equal(e.push(i === 2 ? quiet : voice), null);
  assert.deepEqual(e.drain(), [{ type: 'resumed', id: first.id }]);
  for (let i = 0; i < 49; ++i) assert.equal(e.push(quiet), null);
  const complete = e.push(quiet);
  assert.equal(complete.length, 2620);
  assert.equal(e.completedBoundary.reason, 'silence');
  assert.notEqual(e.completedEarlyId, first.id);
});

test('tentative captions respect standby, the current utterance, abort and hidden pages', async () => {
  let now = 100;
  const window = { performance: { now: () => now }, AgentXVoiceCapture: require('../../../public/js/voice/voice-capture') };
  const document = { hidden: false };
  const code = require('node:fs').readFileSync(require.resolve('../public/conversation-settings'), 'utf8');
  require('node:vm').runInNewContext(code, { window, document });
  const status = { textContent: '' }, conversation = { state: 'hearing', selection: { wakeWord: true } };
  const caption = window.ConversationSettings.liveCaption({ status, current: () => conversation, french: () => true });
  const control = new AbortController();
  const offer = async text => { await caption.observe(Promise.resolve({ text }), control.signal); await tick(); };
  await offer('une conversation dans la pièce');
  await offer('Hey Nestor');
  await offer('Hey Nestor, stop');
  conversation.captureFollowup = true;
  conversation.session = { defaultLanguage: 'fr' };
  conversation.selection.language = 'auto';
  await offer('Daw-Nestor !');
  await offer('DOG NESTOR.');
  assert.equal(status.textContent, '');
  assert.equal(caption.firstCaptionAt(), undefined);
  conversation.selection.language = 'en';
  await offer('Dog Nestor!');
  assert.match(status.textContent, /Dog Nestor!/);
  caption.reset();
  conversation.captureFollowup = false;
  await offer('Hey Nestor, trouve un livre');
  assert.equal(caption.firstCaptionAt(), 100);
  now = 200;
  await offer('Hey Nestor, trouve un livre sur la nature');
  assert.equal(caption.firstCaptionAt(), 100);
  assert.match(status.textContent, /provisoire.*trouve un livre/);
  const pending = deferred();
  assert.equal(caption.observe(pending.promise, control.signal), pending.promise);
  caption.reset();
  assert.equal(caption.firstCaptionAt(), undefined);
  conversation.captureFollowup = true;
  await offer('sur les oiseaux');
  pending.resolve({ text: 'résultat tardif' });
  await tick();
  document.hidden = true;
  await offer('hors écran');
  document.hidden = false; control.abort();
  await offer('ancien son');
  assert.match(status.textContent, /provisoire.*sur les oiseaux/);
  assert.equal(caption.firstCaptionAt(), 200);
});
