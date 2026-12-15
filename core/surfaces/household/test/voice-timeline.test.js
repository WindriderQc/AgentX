'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { VoiceTimeline } = require('../../../public/js/voice/voice-timeline');
const { Conversation } = require('../../../public/js/voice/browser-conversation');
const { publicAudit } = require('../persona-records');
const { normalizeVoiceTimings, MAX_OFFSET_MS } = require('../../../src/services/voice/timeline');
const { createBrowserSessionControls } = require('../browser-session-controls');

const tick = () => new Promise(resolve => setImmediate(resolve));
const nextTimer = () => new Promise(resolve => setTimeout(resolve, 10));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };

// A voice loop on a clock the test moves: every step of a turn costs known milliseconds.
function loop(overrides = {}) {
  const clock = { at: 1000 }, sent = [];
  let utterance, speech;
  const audio = { listen(callback, onSpeech) { utterance = callback; speech = onSpeech; }, quiet() {}, close() {}, async play() {} };
  const io = { now: () => clock.at, holdingDelayMs: null, wakeAckDelayMs: 0,
    async openAudio() { return audio; }, async createSession() { return { sessionId: 'family-1' }; },
    async transcribe() { clock.at += 600; return 'Bonjour Nestor'; },
    async turn(_session, _text, _signal, delta) { clock.at += 4000; delta('Voici la réponse. '); return { text: 'Voici la réponse.' }; },
    async synthesize(reply) { clock.at += 500; return reply.text; }, message() {},
    async timings(session, turnId, timings) { sent.push({ sessionId: session.sessionId, turnId, timings }); return { turnId }; },
    ...overrides };
  const conversation = new Conversation(io, () => {});
  return { conversation, audio, clock, sent, say: capture => utterance(new Blob(['sample']), capture), beginSpeech: () => speech() };
}

test('the first caption and final message are timed from the current speech onset', async t => {
  const h = loop({ firstCaptionAt: () => 750, message(role) { if (role === 'user') h.clock.at += 25; } });
  t.after(() => h.conversation.stop());
  await h.conversation.start({ language: 'fr' });
  await h.say({ speechOnsetAt: 100 });
  const timing = { onsetToEndpointMs: 900, onsetToDraftMs: 650, onsetToFinalMs: 1525 };
  assert.deepEqual(h.sent[0].timings.transcriptTiming, timing);
  assert.deepEqual(normalizeVoiceTimings(h.sent[0].timings).transcriptTiming, timing);
  // A draft left over from a previous onset cannot qualify a later turn.
  await h.say({ speechOnsetAt: h.clock.at - 200 });
  assert.deepEqual(h.sent.at(-1).timings.transcriptTiming, { onsetToEndpointMs: 200, onsetToFinalMs: 825 });
});

test('invalid caption order, absolute timestamps and text stay out of transcript timing', () => {
  const normalize = transcriptTiming => normalizeVoiceTimings({ sttDone: 300, transcriptTiming }).transcriptTiming;
  assert.equal(normalize({ onsetToDraftMs: 30 }), undefined);
  assert.equal(normalize({ onsetToEndpointMs: MAX_OFFSET_MS + 1 }), undefined);
  for (const invalid of [-1, null, '1', NaN, Infinity]) {
    assert.deepEqual(normalize({ onsetToEndpointMs: 50, onsetToDraftMs: invalid, onsetToFinalMs: invalid }), { onsetToEndpointMs: 50 });
  }
  assert.deepEqual(normalize({ onsetToEndpointMs: 50, onsetToDraftMs: 60, onsetToFinalMs: 40, text: 'private', onsetAt: 20 }),
    { onsetToEndpointMs: 50 });
});

test('a mark keeps its first offset from the end of speech; unknown marks are ignored', () => {
  const clock = { at: 50 };
  const timeline = new VoiceTimeline(() => clock.at);
  clock.at = 690.4; timeline.mark('sttDone');
  clock.at = 900; timeline.mark('sttDone'); timeline.mark('firstWord');
  assert.deepEqual(timeline.values(), { sttDone: 640, interrupted: false });
  assert.deepEqual(timeline.values(true), { sttDone: 640, interrupted: true });
});

test('a timeline is sent once, only for a turn that reached the model, and a failure is silent', async () => {
  const sent = [], send = async values => { sent.push(values); return {}; };
  const unsent = new VoiceTimeline(() => 0); unsent.mark('sttDone');
  await unsent.report(send);
  assert.deepEqual(sent, [], 'no model turn: nothing to attach it to');
  const timeline = new VoiceTimeline(() => 0); timeline.mark('requestSent');
  await timeline.report(send); await timeline.report(send);
  assert.equal(sent.length, 1);
  const failing = new VoiceTimeline(() => 0); failing.mark('requestSent');
  await failing.report(async () => { throw new Error('offline'); });
});

test('a turn Core has not recorded yet gets its timeline once more when the turn’s request ends', async () => {
  const ended = deferred(), sent = [];
  const timeline = new VoiceTimeline(() => 0); timeline.mark('requestSent');
  let interrupted = false;
  const reporting = timeline.report(async values => { sent.push(values); return sent.length === 1 ? { pending: true } : {}; }, () => interrupted, ended.promise);
  await tick();
  assert.equal(sent.length, 1, 'it waits for the request to end');
  interrupted = true; ended.resolve(); await reporting;
  assert.deepEqual(sent.map(values => values.interrupted), [false, true]);
  // Still pending the second time: never a loop.
  const stuck = new VoiceTimeline(() => 0); stuck.mark('requestSent'); let attempts = 0;
  await stuck.report(async () => { attempts++; return { pending: true }; });
  assert.equal(attempts, 2);
});

test('a voice turn reports its offsets from the end of speech when its first reply clause plays', async () => {
  const h = loop();
  await h.conversation.start({ language: 'fr' }); await h.say();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].sessionId, 'family-1');
  assert.match(h.sent[0].turnId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(h.sent[0].timings, { sttDone: 600, requestSent: 600, firstDelta: 4600, firstClause: 4600, ttsRequested: 4600, ttsReady: 5100, firstAudio: 5100, interrupted: false, playbackOutcome: 'completed' });
  await h.say();
  assert.equal(h.sent.length, 2, 'one report per turn');
  assert.notEqual(h.sent[1].turnId, h.sent[0].turnId);
  h.conversation.stop();
});

test('a measure keeps a reported duration beside the marks; anything else is ignored', () => {
  const timeline = new VoiceTimeline(() => 0);
  timeline.mark('requestSent');
  timeline.measure('sttServer', 449.6); timeline.measure('audioMs', 4200); timeline.measure('silenceMs', 1000);
  timeline.measure('sttServer', '450'); timeline.measure('audioMs', -1); timeline.measure('silenceMs', NaN); timeline.measure('uploadGuess', 3);
  assert.deepEqual(timeline.values(), { requestSent: 0, sttServer: 450, audioMs: 4200, silenceMs: 1000, interrupted: false });
});

test('a voice turn keeps playback requested, frame scheduled and non-silent signal scheduled separate', async () => {
  const h = loop();
  h.audio.play = async (_bytes, _signal, _review, _gain, callbacks) => {
    assert.deepEqual(h.sent, [], 'a playback request is not a scheduling receipt');
    h.clock.at += 100;
    callbacks.onScheduled();
    assert.deepEqual(h.sent, [], 'silent padding does not attest a signal');
    h.clock.at += 400;
    callbacks.onSignalScheduled();
  };
  await h.conversation.start({ language: 'fr' }); await h.say();
  assert.deepEqual(h.sent[0].timings, { sttDone: 600, requestSent: 600, firstDelta: 4600, firstClause: 4600, ttsRequested: 4600, ttsReady: 5100,
    firstAudio: 5100, firstFrameScheduled: 5200, firstSignalScheduled: 5600, interrupted: false,
    playbackCounts: { replySegments: 1, repeatedReplySegments: 0, noticeSegments: 0 } });
  assert.deepEqual(normalizeVoiceTimings(h.sent[0].timings), h.sent[0].timings);
  h.conversation.stop();
});

test('the first and final receipts separate notices, distinct reply segments and a consecutive repeat', async t => {
  const first = 'Le bateau traverse le grand lac.', next = 'Les oiseaux attendent sur la rive.';
  const played = [];
  const h = loop({ naturalFamilySpeech: true,
    async turn(_session, _text, _signal, delta, { onNotice, onSayEnd }) {
      onNotice(first);
      for (const part of [first, next, first, first]) { delta(part); onSayEnd(); }
      return { text: first };
    }
  });
  t.after(() => h.conversation.stop());
  h.audio.play = async (bytes, _signal, _review, _gain, callbacks) => {
    played.push(bytes); h.clock.at += 100;
    callbacks.onSignalScheduled({ aheadMs: 10 });
    callbacks.onSignalScheduled({ aheadMs: 20 }); // Repeated callback from one player is one segment.
  };
  await h.conversation.start({ language: 'fr' }); await h.say(); await tick();
  assert.deepEqual(played, [first, first, next, first, first]);
  assert.equal(h.sent.length, 2, 'no extra network writes per segment');
  const [start, end] = h.sent.map(row => row.timings);
  assert.deepEqual(start.playbackCounts, { replySegments: 1, repeatedReplySegments: 0, noticeSegments: 1 });
  assert.deepEqual(end.playbackCounts, { replySegments: 4, repeatedReplySegments: 1, noticeSegments: 1 });
  assert.equal(start.firstSignalScheduled, end.firstSignalScheduled);
  assert.equal(end.playbackOutcome, 'completed');
  assert.doesNotMatch(JSON.stringify(h.sent), /bateau|oiseaux/);
  const api = controls();
  await api.post({ turnId: api.recorded, timings: end });
  assert.deepEqual(publicAudit(api.updates[0].update.$set).voiceTimings.playbackCounts, end.playbackCounts);
});

test('short replies, different segments and notices interrupt a repetition sequence', () => {
  const timeline = new VoiceTimeline(() => 0), part = 'Le bateau traverse le grand lac.';
  timeline.mark('requestSent');
  timeline.recordSegmentSignal(part, true);
  assert.deepEqual(timeline.values(), { requestSent: 0, interrupted: false,
    playbackCounts: { replySegments: 0, repeatedReplySegments: 0, noticeSegments: 1 } });
  for (const text of [part, 'Très bien.', 'Très bien.', part]) timeline.recordSegmentSignal(text, false);
  timeline.recordSegmentSignal(part, true);
  timeline.recordSegmentSignal(part, false);
  assert.deepEqual(timeline.values().playbackCounts, { replySegments: 5, repeatedReplySegments: 0, noticeSegments: 2 });
  assert.doesNotMatch(JSON.stringify(timeline), /bateau|bien/);
  timeline.recordSegmentSignal(part.replace(' ', '   '), false);
  assert.equal(timeline.values().playbackCounts.repeatedReplySegments, 1);
});

test('an interruption keeps only segments already scheduled, even if a late callback follows', async t => {
  const h = loop({ async interrupt() {},
    async turn(_session, _text, _signal, delta, { onSayEnd }) {
      const line = 'Le bateau traverse le grand lac.';
      delta(line); onSayEnd(); delta(line); return { text: line };
    }
  });
  t.after(() => h.conversation.stop());
  let attempts = 0;
  h.audio.play = async (_bytes, _signal, _review, _gain, callbacks) => {
    if (++attempts === 2) h.conversation.interrupt();
    callbacks.onSignalScheduled();
  };
  await h.conversation.start({ language: 'fr' }); await h.say(); await tick();
  const end = h.sent.at(-1).timings;
  assert.equal(attempts, 2);
  assert.equal(end.interrupted, true);
  assert.equal(end.playbackOutcome, 'interrupted');
  assert.deepEqual(end.playbackCounts, { replySegments: 1, repeatedReplySegments: 0, noticeSegments: 0 });
});

test('Core accepts only bounded, consistent playback counts and keeps legacy evidence intact', () => {
  const marks = { requestSent: 0, firstSignalScheduled: 0 };
  const counts = { replySegments: 2, repeatedReplySegments: 1, noticeSegments: 0 };
  const normalize = playbackCounts => normalizeVoiceTimings({ ...marks, playbackCounts });
  assert.deepEqual(normalize({ ...counts, text: 'private', hash: 'secret' }).playbackCounts, counts);
  for (const invalid of [undefined, null, [], {}, { ...counts, replySegments: 1 }, { ...counts, repeatedReplySegments: -1 },
    { ...counts, replySegments: 4097 }, { ...counts, noticeSegments: 4097 }, { ...counts, noticeSegments: '0' },
    { ...counts, repeatedReplySegments: 0.5 }, { replySegments: 0, repeatedReplySegments: 0, noticeSegments: 1 }]) {
    assert.deepEqual(normalize(invalid), { ...marks, interrupted: false });
  }
  assert.equal(normalizeVoiceTimings({ requestSent: 0, playbackCounts: counts }).playbackCounts, undefined);
  const timeline = new VoiceTimeline(() => 0);
  for (let i = 0; i < 4100; i++) timeline.recordSegmentSignal('Le bateau traverse le grand lac.', false);
  assert.deepEqual(normalizeVoiceTimings(timeline.values()).playbackCounts,
    { replySegments: 4096, repeatedReplySegments: 4095, noticeSegments: 0 });
});

test('a failed player retains the request time without inventing scheduled audio', async () => {
  const h = loop();
  h.audio.play = async () => { throw new Error('No output device'); };
  await h.conversation.start({ language: 'fr' }); await h.say();
  assert.equal(h.sent[0].timings.firstAudio, 5100);
  assert.equal(h.sent[0].timings.firstFrameScheduled, undefined);
  assert.equal(h.sent[0].timings.firstSignalScheduled, undefined);
  h.conversation.stop();
});

test('a voice turn reports what explains its transcription: silence waited, clip length and recognition time', async () => {
  let utterance;
  const h = loop({ async transcribe() { h.clock.at += 600; return { text: 'Bonjour Nestor', sttMs: 450 }; } });
  h.audio.listen = callback => { utterance = callback; };
  await h.conversation.start({ language: 'fr' });
  await utterance(new Blob(['sample']), { audioMs: 4200.4, silenceMs: 1000 });
  assert.deepEqual(h.sent[0].timings, { sttDone: 600, requestSent: 600, firstDelta: 4600, firstClause: 4600, ttsRequested: 4600, ttsReady: 5100, firstAudio: 5100,
    silenceMs: 1000, audioMs: 4200, sttServer: 450, interrupted: false, playbackOutcome: 'completed' });
  h.conversation.stop();
});

test('the holding phrase and a waiting notice are not the reply’s first audio', async () => {
  const slow = deferred(), played = [];
  const h = loop({ holdingDelayMs: 5,
    async turn(_session, _text, _signal, _delta, options) { options.onNotice('Un instant, je termine un test en cours.'); return slow.promise; } });
  h.audio.play = async bytes => { played.push(bytes); };
  await h.conversation.start({ language: 'fr' }); const exchange = h.say();
  await nextTimer(); await nextTimer();
  assert.equal(played.length, 2, 'the notice and the holding phrase were heard');
  assert.deepEqual(h.sent, [], 'neither is the reply');
  h.clock.at += 7000; slow.resolve({ text: 'Voici la réponse.' }); await exchange;
  const { timings } = h.sent[0];
  assert.equal(h.sent.length, 1);
  assert.ok(timings.holdingPhrase < timings.firstDelta, 'the phrase started before the unstreamed reply arrived');
  assert.ok(timings.firstAudio > timings.firstDelta);
  assert.equal(played.at(-1), 'Voici la réponse.');
  h.conversation.stop();
});

for (const fault of ['synthesis', 'partial-playback']) {
  test('a Family waiting notice with failed ' + fault + ' still permits the final answer once', async t => {
    const notice = 'Je vérifie la disponibilité.', final = 'Voici la réponse finale.', played = [];
    const h = loop({ naturalFamilySpeech: true,
      async turn(_session, _text, _signal, delta, { onNotice, onSayEnd }) {
        onNotice(notice); await tick(); delta(final); onSayEnd(); return { text: final };
      },
      async synthesize({ text }) {
        if (text === notice && fault === 'synthesis') throw Error('Synthetic notice synthesis failed');
        return text;
      }
    });
    h.audio.play = async (text, _signal, _flag, _gain, callbacks) => {
      assert.ok(text); played.push(text);
      if (text === notice) throw Object.assign(Error('Synthetic truncated notice'), { playbackStarted: true });
      callbacks.onSignalScheduled({});
    };
    t.after(() => h.conversation.stop());
    await h.conversation.start({ language: 'fr' }); await h.say();
    assert.deepEqual(played, fault === 'synthesis' ? [final] : [notice, final]);
    assert.equal(h.conversation.state, 'listening');
    assert.equal(h.sent.at(-1).timings.playbackOutcome, 'completed');
    assert.ok(h.sent.at(-1).timings.firstSignalScheduled !== undefined);
  });
}

test('a turn interrupted before any reply audio still reports, marked interrupted and without first audio', async () => {
  let turns = 0;
  const h = loop({
    turn(_session, _text, signal) {
      if (++turns > 1) return Promise.resolve({ text: 'Deuxième réponse.' });
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    },
    async transcribe() { h.clock.at += 600; return turns ? 'Attends, autre chose' : 'Bonjour Nestor'; },
    async interrupt() {} });
  h.audio.canInterrupt = true;
  await h.conversation.start({ language: 'fr', interruption: true });
  const first = h.say(); await tick(); await tick();
  h.beginSpeech(); await h.say(); await first;
  const interrupted = h.sent.find(row => row.timings.interrupted);
  assert.ok(interrupted, 'the interrupted turn is reported');
  assert.equal(interrupted.timings.firstAudio, undefined);
  assert.equal(interrupted.timings.requestSent, 600);
  assert.equal(h.sent.length, 2, 'and the turn that replaced it reports its own');
  h.conversation.stop();
});

test('speech that never becomes a model turn, a typed message and a surface without timings report nothing', async () => {
  const silent = loop({ async transcribe() { return ''; } });
  await silent.conversation.start({ language: 'fr' }); await silent.say();
  assert.deepEqual(silent.sent, []);
  const typed = loop();
  await typed.conversation.start({ language: 'fr' });
  assert.equal(await typed.conversation.typed('Bonjour par écrit'), true);
  assert.deepEqual(typed.sent, [], 'a typed turn has no end of speech');
  typed.conversation.stop();
  const unwired = loop({ timings: undefined });
  await unwired.conversation.start({ language: 'fr' }); await unwired.say();
  assert.equal(unwired.conversation.state, 'listening');
  unwired.conversation.stop();
});

test('Core keeps the known measures beside the marks and drops an unusable one without refusing the timeline', () => {
  assert.deepEqual(normalizeVoiceTimings({ sttDone: 640, silenceMs: 1000, audioMs: 4200.4, sttServer: 449.6, uploadGuess: 3 }),
    { sttDone: 640, silenceMs: 1000, audioMs: 4200, sttServer: 450, interrupted: false });
  assert.deepEqual(normalizeVoiceTimings({ sttDone: 640, sttServer: '450', audioMs: -1, silenceMs: MAX_OFFSET_MS + 1 }), { sttDone: 640, interrupted: false });
  assert.equal(normalizeVoiceTimings({ sttServer: 450, audioMs: 4200 }), null, 'measures alone are not a timeline');
});

test('Core keeps only known marks as bounded whole numbers', () => {
  assert.deepEqual(normalizeVoiceTimings({ sttDone: 640.4, requestSent: 650, firstDelta: 4200, holdingPhrase: 3000, firstAudio: 5100.6, interrupted: true,
    note: 'free text', turnId: 'x' }), { sttDone: 640, requestSent: 650, firstDelta: 4200, holdingPhrase: 3000, firstAudio: 5101, interrupted: true });
  assert.deepEqual(normalizeVoiceTimings({ requestSent: 0, interrupted: 'yes' }), { requestSent: 0, interrupted: false });
  for (const invalid of [null, 'text', [], {}, { note: 'only unknown' }, { sttDone: -1 }, { sttDone: '640' }, { sttDone: NaN },
    { sttDone: Infinity }, { firstAudio: MAX_OFFSET_MS + 1 }, { sttDone: 600, firstAudio: { $gt: 0 } }]) {
    assert.equal(normalizeVoiceTimings(invalid), null, JSON.stringify(invalid));
  }
});

test('Core retains bounded recognition evidence without retaining upstream text, audio or arbitrary data', () => {
  const recognitionId = '19b98eab-7a12-4a31-8d40-8802ec82da11';
  const value = normalizeVoiceTimings({ requestSent: 2, recognition: {
    schema: 1, recognitionId, mode: 'early', submittedBytes: 64044, captureBytes: 96044,
    requestedLanguage: 'fr', decodedLanguage: 'fr', languageSource: 'requested',
    audioSeconds: 2, speechSeconds: 1.6, queueMs: 0, decodeMs: 120, segments: 1,
    device: 'cuda', computeType: 'int8_float16', normalizationChanged: false,
    text: 'not telemetry', rawText: 'not telemetry either', audio: 'not retained',
    model: '/private/model', confidence: 1, prompt: 'not retained',
    avgLogProbability: -0.6, maxNoSpeechProbability: 0.02, maxCompressionRatio: 1.1
  } });
  assert.deepEqual(value.recognition, {
    schema: 1, recognitionId, mode: 'early', submittedBytes: 64044, captureBytes: 96044,
    requestedLanguage: 'fr', decodedLanguage: 'fr', languageSource: 'requested',
    audioSeconds: 2, speechSeconds: 1.6, queueMs: 0, decodeMs: 120, segments: 1,
    device: 'cuda', computeType: 'int8_float16', normalizationChanged: false,
    avgLogProbability: -0.6, maxNoSpeechProbability: 0.02, maxCompressionRatio: 1.1
  });
  const rejected = normalizeVoiceTimings({ requestSent: 2, recognition: {
    schema: 1, recognitionId: '<script>', mode: 'guessed', submittedBytes: -1, captureBytes: Infinity,
    requestedLanguage: 'private text', decodedLanguage: 'fr-CA', languageSource: 'guessed',
    queueMs: '3', decodeMs: -1, segments: 0.5, avgLogProbability: 1,
    maxNoSpeechProbability: 2, maxCompressionRatio: NaN, device: 'custom',
    computeType: 'custom', normalizationChanged: 'true'
  } });
  assert.equal(rejected.recognition, undefined, 'a schema number alone is not evidence');
  for (const recognition of [null, [], 'text', { schema: 2, text: 'unknown' }, { schema: 1 }]) {
    assert.equal(normalizeVoiceTimings({ requestSent: 2, recognition }).recognition, undefined);
  }
});

test('recognition evidence remains correlated while Core waits for the canonical turn', async () => {
  const ended = deferred(), snapshots = [], timeline = new VoiceTimeline(() => 0);
  const recognitionId = '19b98eab-7a12-4a31-8d40-8802ec82da11';
  timeline.transcription({ text: 'Bonjour', recognitionId, recognition: { schema: 1, queueMs: 0, decodeMs: 200 } },
    { mode: 'complete', submittedBytes: 2044, captureBytes: 2044 });
  timeline.mark('requestSent');
  const reporting = timeline.report(async values => { snapshots.push(values); return snapshots.length === 1 ? { pending: true } : {}; }, () => false, ended.promise);
  await tick(); ended.resolve(); await reporting;
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].recognition.recognitionId, recognitionId);
  assert.deepEqual(snapshots[1].recognition, snapshots[0].recognition);
  assert.deepEqual(normalizeVoiceTimings(snapshots[1]), snapshots[1]);
});

// The voice-timings route over synthetic turns: one recorded, one still in flight.
function controls() {
  const routes = {}, updates = [];
  const recorded = '33333333-3333-4333-8333-333333333333', inFlight = '44444444-4444-4444-8444-444444444444';
  const activePersonaTurns = new Map([['session-1', { clientTurnId: inFlight, snapshot: { packId: 'kidx_nestor', scopeId: 'family' } }]]);
  const register = createBrowserSessionControls({ personas: { get() {}, post(path, handler) { routes[path] = handler; } }, activePersonaTurns,
    conversations: { async updateTurn(filter, update) {
      updates.push({ filter, update });
      return filter.clientTurnId === recorded ? { _id: 'audit-1', voiceTimings: update.$set.voiceTimings } : null;
    } },
    envelope: (res, data, status = 200) => res.reply(status, data), fail: (res, status, message, code) => res.reply(status, { message, code }),
    cleanText: value => String(value || ''), validClientTurnId: value => typeof value === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(value),
    nestorClient: async () => ({}) });
  register('/family', 'kidx_nestor', 'family');
  register('/llmx', 'kidx_nestor', 'family', { get() {}, post(path, handler) { routes['llmx:' + path] = handler; } }, 'llmx');
  const post = (body, sessionId = 'session-1') => new Promise(resolve => routes['/family/sessions/:sessionId/voice-timings'](
    { params: { sessionId }, body }, { reply: (status, data) => resolve({ status, data }) }));
  return { post, updates, routes, recorded, inFlight };
}

test('timings are stored on the recorded voice turn of that session and space, by client turn', async () => {
  const h = controls();
  const stored = await h.post({ turnId: h.recorded, timings: { sttDone: 640, requestSent: 650, firstAudio: 5100, extra: 'dropped' } });
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.data, { turnId: h.recorded, voiceTimings: { sttDone: 640, requestSent: 650, firstAudio: 5100, interrupted: false } });
  assert.deepEqual(h.updates[0], { filter: { sessionId: 'session-1', clientTurnId: h.recorded, packId: 'kidx_nestor', scopeId: 'family', channel: 'voice' },
    update: { $set: { voiceTimings: { sttDone: 640, requestSent: 650, firstAudio: 5100, interrupted: false } } } });
});

test('recognition identity follows the same session and turn filter as the voice timeline', async () => {
  const h = controls(), recognitionId = '19b98eab-7a12-4a31-8d40-8802ec82da11';
  const stored = await h.post({ turnId: h.recorded, timings: { sttDone: 2, recognition: {
    schema: 1, recognitionId, mode: 'early', decodeMs: 400, text: 'never copied'
  } } });
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.data.voiceTimings.recognition, { schema: 1, recognitionId, decodeMs: 400, mode: 'early' });
  assert.equal(h.updates[0].filter.clientTurnId, h.recorded);
  assert.equal(h.updates[0].filter.sessionId, 'session-1');
  assert.equal(h.updates[0].filter.scopeId, 'family');
  assert.equal(h.updates[0].update.$set.voiceTimings.recognition.text, undefined);
});

test('a turn still in flight answers pending; an unknown turn and invalid timings are refused', async () => {
  const h = controls();
  assert.deepEqual(await h.post({ turnId: h.inFlight, timings: { requestSent: 650 } }), { status: 202, data: { pending: true, turnId: h.inFlight } });
  assert.equal((await h.post({ turnId: h.inFlight, timings: { requestSent: 650 } }, 'another-session')).data.code, 'VOICE_TIMINGS_TURN_NOT_RECORDED');
  assert.equal((await h.post({ turnId: '55555555-5555-4555-8555-555555555555', timings: { requestSent: 650 } })).status, 404);
  for (const body of [{ turnId: 'short', timings: { requestSent: 650 } }, { turnId: h.recorded, timings: { requestSent: -5 } }, { turnId: h.recorded }, {}]) {
    const refused = await h.post(body);
    assert.equal(refused.status, 400); assert.equal(refused.data.code, 'VOICE_TIMINGS_INVALID');
  }
  assert.equal(h.updates.filter(row => row.filter.clientTurnId === h.recorded).length, 0, 'nothing is written for a refused request');
  assert.equal(h.routes['llmx:/llmx/sessions/:sessionId/voice-timings'], undefined, 'the LLMx consumer has no voice timings route');
});


test('terminal playback and interruption update an already received scheduling snapshot in order', async () => {
  const gate = deferred(), sent = [];
  const timeline = new VoiceTimeline(() => 100);
  timeline.mark('requestSent'); timeline.mark('firstSignalScheduled');
  const send = async values => { sent.push(values); if (sent.length === 1) await gate.promise; return {}; };
  const first = timeline.report(send); await tick();
  timeline.finish('completed'); const completed = timeline.report(send);
  assert.equal(sent.length, 1, 'terminal receipt cannot overtake the older write');
  gate.resolve(); await Promise.all([first, completed]);
  assert.equal(sent.length, 2); assert.equal(sent[0].playbackOutcome, undefined);
  assert.equal(sent[1].playbackOutcome, 'completed');
  await timeline.report(send, () => true);
  assert.equal(sent[2].interrupted, true);
  assert.deepEqual(normalizeVoiceTimings(sent[2]), sent[2]);
  await timeline.report(send, () => true); assert.equal(sent.length, 3, 'identical snapshots are not repeated');
  assert.equal(normalizeVoiceTimings({ requestSent: 0, playbackOutcome: 'invented' }).playbackOutcome, undefined);
});

test('latency breakdown uses consecutive browser observations and excludes holding speech', () => {
  const { summarizeTimings } = require('../../../public/js/voice/voice-timeline');
  assert.deepEqual(summarizeTimings({ silenceMs: 1000, sttDone: 100, requestSent: 120, holdingPhrase: 200,
    firstDelta: 500, firstClause: 600, ttsRequested: 620, ttsReady: 800, firstAudioBytes: 850,
    firstSignalScheduled: 900, firstSignalOutput: 1050 }), {
    endpointMs: 1000, recognitionRemainingMs: 100, dispatchMs: 20, replyTextMs: 380,
    sentenceMs: 100, synthesisQueueMs: 20, synthesisHeadersMs: 180, audioTransportMs: 50,
    audioSchedulingMs: 50, outputEstimateMs: 150, replyEstimateMs: 2050
  });
  assert.deepEqual(summarizeTimings({ holdingPhrase: 20 }), {});
  assert.equal(summarizeTimings({ firstDelta: 100, firstClause: 90 }).sentenceMs, undefined);
  assert.deepEqual(summarizeTimings({ silenceMs: '1000', firstSignalOutput: 50 }), {});
});

test('new latency marks and output estimates survive Core validation without arbitrary payloads', () => {
  let now = 0; const timeline = new VoiceTimeline(() => now);
  timeline.mark('requestSent'); now = 100; timeline.mark('firstClause'); timeline.mark('ttsRequested');
  now = 200; timeline.mark('ttsReady'); now = 210; timeline.mark('firstAudioBytes');
  now = 220; timeline.mark('firstSignalScheduled'); timeline.mark('firstSignalOutput', 70);
  timeline.measure('outputLatencyMs', 30); timeline.measure('playbackQueueMs', 40);
  assert.equal(timeline.values().firstSignalOutput, 290);
  assert.deepEqual(normalizeVoiceTimings(timeline.values()), timeline.values());
  timeline.mark('firstSignalOutput', 900); assert.equal(timeline.values().firstSignalOutput, 290);
});


for (const mode of ['joined', 'separate', 'photo']) {
  test(`an accepted ${mode} wake reaches the scoped timing route and recorded reply exactly once`, async t => {
    let text, answerSignalAt;
    const h = loop({ async transcribe() { h.clock.at += 100; return text; },
      localControl: mode === 'photo' ? words => words === 'Hey Nestor' && { action: 'wake', addressed: true } : undefined });
    t.after(() => h.conversation.stop());
    const ack = deferred();
    h.audio.play = async (bytes, _signal, _review, _gain, callbacks) => {
      if (bytes === "Je t'écoute.") { callbacks.onSignalScheduled({ aheadMs: 20 }); ack.resolve(); }
      else { answerSignalAt = h.clock.at + 90; callbacks.onSignalScheduled({ aheadMs: 90 }); }
    };
    await h.conversation.start({ wakeWord: true, language: 'fr' });
    h.clock.at = 2200;
    text = mode === 'joined' ? 'Hey Nestor, combien font deux et deux ?' : 'Hey Nestor';
    await h.say({ speechOnsetAt: 1000 });
    if (mode !== 'joined') {
      await ack.promise; await tick();
      assert.equal(h.sent.length, 0, 'wake recognition and its audible acknowledgement create no business turn');
      h.clock.at = 4300; text = 'Combien font deux et deux ?';
      await h.say({ speechOnsetAt: 3000 });
    }
    await tick();
    const row = h.sent.at(-1).timings, api = controls();
    assert.deepEqual(row.wake, { mode: mode === 'joined' ? mode : 'separate', onsetToEndpointMs: mode === 'joined' ? 1200 : 3300,
      onsetToRecognitionMs: 1300, ...(mode !== 'joined' && { onsetToAckSignalScheduledMs: 1800 }) });
    const stored = await api.post({ turnId: api.recorded, timings: { ...row, wakeReply: { ms: 1 } } });
    assert.equal(stored.status, 200);
    const saved = api.updates[0].update.$set.voiceTimings;
    assert.deepEqual(stored.data.voiceTimings, saved);
    assert.deepEqual(saved.wake, row.wake);
    const project = responseKind => publicAudit({ voiceTimings: saved, phaseEvidence: { responseKind } }).voiceTimings.wakeReply;
    assert.deepEqual(project('conversation_reply'), { origin: 'browser_vad_onset', end: 'browser_first_signal_output_estimate',
      status: 'estimated', ms: answerSignalAt - 1000 });
    for (const kind of ['work_acknowledgment', 'guardian_relay']) assert.equal(project(kind).status, 'other_response');
    assert.equal(project(undefined).status, 'unclassified');
    text = 'Et ensuite ?'; await h.say({ speechOnsetAt: h.clock.at }); await tick();
    assert.equal(h.sent.at(-1).timings.wake, undefined);
  });
}

test('reading a pending receipt never writes playback evidence for the original request', async t => {
  const h = loop({ async transcribe() { return 'Hey Nestor, combien font deux et deux ?'; },
    async turn() { return { text: 'Ta demande est enregistrée.', awaitingOriginalReply: true }; } });
  t.after(() => h.conversation.stop());
  const heard = [];
  h.audio.play = async (bytes, _signal, _review, _gain, callbacks) => {
    heard.push(bytes); callbacks.onSignalScheduled({ aheadMs: 10 });
  };
  await h.conversation.start({ wakeWord: true, language: 'fr' });
  await h.say({ speechOnsetAt: 900 }); await tick();
  assert.deepEqual(heard, ['Ta demande est enregistrée.']);
  assert.deepEqual(h.sent, []);
});

test('a paused wake never applies to a later activation, and missing output stays unknown', async t => {
  let text = 'Hey Nestor';
  const h = loop({ async transcribe() { return text; } });
  t.after(() => h.conversation.stop());
  await h.conversation.start({ wakeWord: true, language: 'fr' });
  await h.say({ speechOnsetAt: 100 });
  h.conversation.pause();
  await h.conversation.start({ wakeWord: true, language: 'fr' });
  text = 'Hey Nestor, bonjour.';
  h.audio.play = async (_bytes, _signal, _review, _gain, callbacks) => callbacks.onSignalScheduled({});
  await h.say({ speechOnsetAt: 900 }); await tick();
  const saved = h.sent.at(-1).timings;
  assert.equal(saved.wake.onsetToEndpointMs, 100);
  const classify = timings => publicAudit({ voiceTimings: timings, phaseEvidence: { responseKind: 'conversation_reply' } }).voiceTimings.wakeReply;
  assert.ok(Number.isFinite(saved.firstSignalScheduled));
  assert.equal(classify(saved).status, 'output_unobserved');
  await h.say(); await tick(); assert.equal(classify(h.sent.at(-1).timings).status, 'onset_unobserved');
});

test('an interrupted unanswered wake belongs to the original turn', async t => {
  let turnCount = 0;
  const h = loop({
    async transcribe() { return turnCount ? 'Parle-moi des girafes' : 'Hey Nestor, une autre histoire'; },
    turn(_session, _text, signal) {
      if (++turnCount > 1) return { text: 'Une girafe.' };
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))));
    },
    async interrupt() {}
  });
  t.after(() => h.conversation.stop());
  h.audio.canInterrupt = true;
  await h.conversation.start({ language: 'fr', wakeWord: true, interruption: true });
  const first = h.say({ speechOnsetAt: 800 }); await tick(); await tick();
  h.beginSpeech(); await h.say({ speechOnsetAt: h.clock.at }); await first; await tick();
  const old = h.sent.find(row => row.timings.interrupted).timings;
  assert.equal(old.wake.mode, 'joined');
  assert.equal(old.firstSignalOutput, undefined);
  assert.equal(h.sent.find(row => !row.timings.interrupted).timings.wake, undefined);
});

test('the boundary accepts only known bounded evidence without storing page clocks or speech', () => {
  const timings = normalizeVoiceTimings({ requestSent: 5, boundary: { reason: 'soft_tail_limit', sinceFullLevelMs: 2000, text: 'private' },
    wake: { mode: 'separate', onsetToEndpointMs: 1000.5, onsetToAckSignalScheduledMs: 7000, onsetAt: 12, text: 'private' } });
  assert.deepEqual(timings.boundary, { reason: 'soft_tail_limit', sinceFullLevelMs: 2000 });
  assert.deepEqual(timings.wake, { mode: 'separate', onsetToEndpointMs: 1001 });
  assert.equal(normalizeVoiceTimings({ requestSent: 1, wake: { mode: 'other' } }).wake, undefined);
});

test('a browser turn filters equipment before reporting or posting and keeps valid installed voice names', () => {
  const { equipmentReceipt, comparisonReceipt } = require('../../../public/js/voice/voice-timeline');
  for (const path of ['/home/private/decoder', './decoder', '../decoder', 'private/sub/decoder', 'C:\\private\\voice',
    'file:///path/model', 'https://host/private', 'data:secret', 'urn:voice', 'urn:123', 'C:1', '\\\\server\\voice']) {
    const timeline = new VoiceTimeline(() => 0);
    timeline.transcription({ effectiveModel: path, model: 'unused alias' }, {});
    timeline.scheduledVoice({ provider: path, voice: path, language: 'fr' });
    for (const row of [timeline.values(), comparisonReceipt(timeline.values()), equipmentReceipt({ sttModel: path, ttsVoice: path, ttsProvider: path })]) {
      assert.equal(row.sttModel, undefined); assert.equal(row.ttsProvider, undefined); assert.equal(row.ttsVoice, undefined);
    }
  }
  for (const ttsVoice of ['Microsoft Julie Desktop - Français (Canada)', 'am_michael:0.50+ff_siwis:0.50']) {
    assert.deepEqual(equipmentReceipt({ sttModel: 'synthetic/decoder-v2', ttsVoice, ttsProvider: 'windows_sapi', recognitionMode: 'early' }),
      { sttModel: 'decoder-v2', ttsVoice, ttsProvider: 'windows_sapi', recognitionMode: 'early' });
  }
  assert.equal(equipmentReceipt({ recognition: { mode: 'progressive' } }).recognitionMode, 'progressive');
});

test('short transient tail evidence is numeric, bounded and retained with the original silence measurement', () => {
  const boundary = { reason: 'transient_tail_limit', sinceFullLevelMs: 148.4, sinceSustainedMs: 1075.9, text: 'discarded' };
  const data = normalizeVoiceTimings({ requestSent: 12, silenceMs: 148, boundary });
  assert.deepEqual(data.boundary, { reason: 'transient_tail_limit', sinceFullLevelMs: 148, sinceSustainedMs: 1076 });
  assert.equal(data.silenceMs, 148);
  boundary.sinceSustainedMs = -1;
  assert.equal(normalizeVoiceTimings({ requestSent: 12, boundary }).boundary.sinceSustainedMs, undefined);
});
