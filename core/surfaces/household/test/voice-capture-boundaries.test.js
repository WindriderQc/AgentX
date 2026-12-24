'use strict';
// Synthetic PCM and fake browser tracks only. No microphone, service or private audio.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const capture = require('../../../public/js/voice/voice-capture');
const { Endpoint, MAX_CAPTURE_BYTES } = capture;
const { Conversation, EchoGuard } = require('../public/browser-conversation');
const flush = () => new Promise(resolve => setImmediate(resolve));
const tone = (count, amplitude = .03) => Float32Array.from({ length: count }, (_, i) => amplitude * Math.sin(2 * Math.PI * i / 32));
const overflow = /This utterance is longer than the accepted size.*No partial message was sent/;

for (const rate of [16000, 44100, 48000]) test(`twenty minutes of synthetic silence never starts an utterance at ${rate} Hz`, () => {
  const endpoint = new Endpoint(rate), silence = new Float32Array(1024);
  for (let i = 0; i < Math.ceil(rate * 1200 / silence.length); i++) assert.equal(endpoint.push(silence), null);
  assert.equal(endpoint.speaking, false); assert.equal(endpoint.total, 0); assert.equal(endpoint.frames.length, 0);
  assert.ok(endpoint.preSamples <= rate * .35 + silence.length, 'only bounded preroll remains');
  assert.deepEqual(endpoint.drain(), []);
});

test('twenty minutes of synthetic signal below the default threshold also stays in bounded preroll', () => {
  const rate = 48000, endpoint = new Endpoint(rate), low = tone(1024, .014);
  for (let i = 0; i < Math.ceil(rate * 1200 / low.length); i++) assert.equal(endpoint.push(low), null);
  assert.equal(endpoint.speaking, false); assert.equal(endpoint.total, 0);
  assert.ok(endpoint.preSamples <= rate * .35 + low.length);
});

for (const threshold of [.002, .015, .15]) {
  test(`a softer ending supersedes the early clip at an onset threshold of ${threshold}`, () => {
    const endpoint = new Endpoint(1000, 100, 1000, threshold);
    endpoint.earlySilenceMs = 500;
    const frame = fraction => new Float32Array(100).fill(fraction * threshold);
    for (let i = 0; i < 6; i++) endpoint.push(frame(.8));
    assert.equal(endpoint.speaking, false, 'soft sound alone cannot start a turn');
    endpoint.push(frame(2));
    for (let i = 0; i < 5; i++) endpoint.push(frame(.1));
    const [prefix] = endpoint.drain();
    assert.equal(prefix.type, 'early');
    const soft = frame(.8);
    assert.equal(endpoint.push(soft), null);
    assert.deepEqual(endpoint.drain(), [{ type: 'resumed', id: prefix.id }]);
    for (let i = 0; i < 5; i++) assert.equal(endpoint.push(frame(.1)), null);
    const [ending] = endpoint.drain();
    assert.equal(ending.type, 'early');
    assert.notEqual(ending.id, prefix.id);
    assert.equal(ending.samples[prefix.samples.length], soft[0]);
    for (let i = 0; i < 4; i++) assert.equal(endpoint.push(frame(.1)), null);
    assert.ok(endpoint.push(frame(.1)) instanceof Float32Array);
    assert.equal(endpoint.completedEarlyId, ending.id);
  });
}

test('steady background below onset allows an active turn to finish', () => {
  const room = new Float32Array(100).fill(.012);
  for (const hadRoomTone of [true, false]) {
    const endpoint = new Endpoint(1000);
    if (hadRoomTone) endpoint.push(room);
    endpoint.push(new Float32Array(100).fill(.1));
    let completed;
    for (let i = 0; i < (hadRoomTone ? 10 : 15) && !completed; i++) completed = endpoint.push(room);
    assert.ok(completed instanceof Float32Array);
    assert.equal(endpoint.speaking, false);
  }
});

test('periodic noise below onset cannot keep an active microphone turn open', () => {
  const endpoint = new Endpoint(1000), block = level => new Float32Array(100).fill(level);
  endpoint.earlySilenceMs = 500;
  endpoint.push(block(.035));
  let clip;
  for (let i = 0; i < 20 && !clip; i++) clip = endpoint.push(block(i % 6 === 5 ? .012 : .001));
  assert.ok(clip instanceof Float32Array);
  assert.equal(endpoint.speaking, false);
  assert.deepEqual(endpoint.completedBoundary, { reason: 'soft_tail_limit', sinceFullLevelMs: 2000 });
  assert.ok(endpoint.completedSilenceMs < endpoint.completedBoundary.sinceFullLevelMs);
  for (let i = 0; i < 30; i++) assert.equal(endpoint.push(block(i % 6 === 5 ? .012 : .001)), null);
  assert.equal(endpoint.speaking, false);
});

test('a continuous non-speech tone reaches the exact production byte ceiling without needing a wake word', () => {
  const endpoint = new Endpoint(48000), signal = tone(1024);
  endpoint.listen({ minimumVoiceMs: 100, endSilenceMs: 1000 },
    { progressive: true, standby: true, pauseOnlyInStandby: true, onEarly() {} });
  assert.equal(MAX_CAPTURE_BYTES, 33488896); assert.equal(endpoint.maxSamples, 16744448);
  for (let i = 0; i < endpoint.maxSamples / signal.length; i++) assert.equal(endpoint.push(signal), null);
  assert.equal(endpoint.speaking, true); assert.equal(endpoint.total, endpoint.maxSamples);
  assert.deepEqual(endpoint.drain(), [], 'continuous sound in Family standby generated no previews');
  assert.throws(() => endpoint.push(new Float32Array([.03])), overflow, 'one sample over the actual limit fails');
  assert.equal(endpoint.total, endpoint.maxSamples, 'the failing sample is not appended');
  endpoint.reset(); assert.equal(endpoint.total, 0); assert.equal(endpoint.speaking, false);
  assert.equal(endpoint.push(new Float32Array(1024)), null);
});

test('isolated synthetic impulses do not become an utterance, while a sufficient pause resets non-speech onset', () => {
  const endpoint = new Endpoint(1000), impulse = new Float32Array(20).fill(.1), quiet = new Float32Array(20);
  for (let i = 0; i < 1000; i++) {
    for (let j = 0; j < 3; j++) assert.equal(endpoint.push(impulse), null);
    for (let j = 0; j < 10; j++) assert.equal(endpoint.push(quiet), null);
  }
  assert.equal(endpoint.speaking, false); assert.equal(endpoint.total, 0);
  for (let j = 0; j < 10; j++) assert.equal(endpoint.push(impulse), null);
  assert.equal(endpoint.speaking, true);
  let result; for (let j = 0; j < 50; j++) result = endpoint.push(quiet);
  assert.ok(result.length > 0); assert.equal(endpoint.total, 0); assert.equal(endpoint.speaking, false);
});

test('an unrelated continuous tone is not rejected as speaker echo when the playback reference is silent', () => {
  const echo = new EchoGuard(48000), signal = tone(1024), silentReference = new Float32Array(1024);
  for (let i = 0; i < 30; i++) assert.equal(echo.isEcho(signal, silentReference), false);
});

function syntheticBrowser(maxSamples = 2000) {
  const tracks = [], contexts = [], nodes = [];
  const connection = () => ({ connect() {}, disconnect() {} });
  const window = {
    isSecureContext: true, performance: { now: () => time * 1000 },
    crypto: require('node:crypto').webcrypto,
    AgentXVoiceCapture: {
      ...capture,
      // Accelerate only the transport lifecycle test. The production limit is tested above.
      Endpoint: class extends Endpoint { constructor(...args) { super(...args); this.maxSamples = maxSamples; } }
    },
    navigator: { mediaDevices: { async getUserMedia() {
      const track = { enabled: true, stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ echoCancellation: true }) };
      tracks.push(track); return { getTracks: () => [track], getAudioTracks: () => [track] };
    } } },
    AudioContext: class {
      constructor() { this.sampleRate = 1000; this.state = 'running'; this.destination = {}; contexts.push(this); }
      audioWorklet = { addModule: async () => {} };
      async resume() {} async close() { this.state = 'closed'; }
      createMediaStreamSource() { return connection(); }
    },
    AudioWorkletNode: class {
      constructor() { nodes.push(this); }
      port = { postMessage(data) { this.epoch = data.epoch; } };
      connect() {} disconnect() { this.disconnected = true; }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../../public/js/voice/browser-conversation'), 'utf8'),
    { window, URL, AbortController, Blob, setTimeout, clearTimeout });
  let time = 0;
  return { api: window.NestorConversation, tracks, contexts, nodes,
    send(value = 0, count = 20) {
      const node = nodes.at(-1); time += count / 1000;
      node.port.onmessage?.({ data: { samples: new Float32Array(count).fill(value), epoch: node.port.epoch, time } });
    }
  };
}

test('standby bounds pause retries, hears the complete wake request and restores live follow-ups', async t => {
  const browser = syntheticBrowser(20000), early = [], final = [], turns = [];
  const ended = Promise.withResolvers();
  const conversation = new Conversation({
    openAudio: (signal, onError) => browser.api.openAudio(signal, onError),
    createSession: async () => ({}),
    transcribeEarly: async blob => { early.push((blob.size - 44) / 2); return { text: 'Hey Nestor, début' }; },
    transcribe: async blob => { final.push((blob.size - 44) / 2); return { text: 'Hey Nestor, fin' }; },
    turn: async (_session, text) => { turns.push(text); return { text: '' }; }, message() {},
    transcriptionEnded: () => ended.resolve()
  });
  t.after(() => conversation.stop());
  await conversation.start({ wakeWord: true, language: 'fr' });
  const phrase = async () => {
    for (const pause of [200, 200, 500, 500]) {
      browser.send(.05, 300); browser.send(0, pause); await flush();
    }
  };
  await phrase();
  assert.deepEqual(early, [500, 1800]);
  assert.deepEqual(turns, []);
  browser.send(.05, 300); browser.send(0, 1000); await ended.promise;
  assert.deepEqual(final, [3900]); assert.deepEqual(turns, ['fin']);
  early.length = 0;
  await phrase();
  assert.deepEqual(early, [500, 1000, 1800, 2600]);
});

test('Family standby waits for a pause through repeated ambient speech and hears the next long wake', async t => {
  const browser = syntheticBrowser(10000), previews = [], turns = [], final = [], timings = [];
  const ended = Promise.withResolvers();
  let words = 'On parle ensemble.';
  const conversation = new Conversation({
    naturalFamilySpeech: true,
    openAudio: (signal, failed) => browser.api.openAudio(signal, failed),
    createSession: async () => ({ defaultLanguage: 'fr' }),
    transcribeEarly: async blob => { previews.push((blob.size - 44) / 2); return { text: words }; },
    transcribe: async blob => { final.push(blob.size); return { text: words }; },
    transcriptionDone: (_, values) => timings.push(values),
    transcriptionEnded: () => { if (turns.length) ended.resolve(); },
    turn: async (_session, text) => { turns.push(text); return { text: '' }; },
    timings() {}, message() {}
  });
  t.after(() => conversation.stop());
  await conversation.start({ wakeWord: true, language: 'fr' });
  const say = async () => {
    for (let i = 0; i < 150; i++) browser.send(.05, 20);
    browser.send(0, 200); await flush();
  };
  for (let i = 0; i < 12; i++) {
    if (i === 11) words = 'On a dit « Hey Nestor » pour rire.';
    await say();
    browser.send(0, 800); await flush();
    assert.equal(conversation.wake.active(), false);
    assert.equal(conversation.state, 'listening');
  }
  assert.deepEqual(turns, []);
  assert.deepEqual(previews, Array(12).fill(3200));
  const question = 'Est-ce que tu peux me montrer une photo de vacances à la plage ?';
  words = 'Hey Nestor, ' + question;
  browser.send(.04, 60); browser.send(0, 120); // brief clatter before the wake word
  await say();
  assert.equal(previews.at(-1), 3380, 'the whole address including its lead-in is preserved');
  browser.send(0, 450); await flush();
  assert.deepEqual(turns, [question]);
  await ended.promise;
  assert.equal(timings.at(-1).silenceMs, 650);
  assert.deepEqual(final, []);
  previews.length = 0;
  await say();
  assert.deepEqual(previews, [2000, 3200], 'open follow-ups still get rolling recognition');
});

test('Family standby keeps the initial call and a quiet ending across two pauses at 48 kHz', () => {
  const endpoint = new Endpoint(48000), full = tone(1024, .05), soft = tone(1024, .015), silence = new Float32Array(1024);
  endpoint.listen({ minimumVoiceMs: 100, endSilenceMs: 1000 },
    { progressive: true, standby: true, pauseOnlyInStandby: true, onEarly() {} });
  const feed = (frame, count) => { for (let i = 0; i < count; i++) assert.equal(endpoint.push(frame), null); };
  feed(full, 141); // 3,008 ms, including the original address
  feed(silence, 9);
  assert.deepEqual(endpoint.drain(), []);
  feed(silence, 1);
  const [first] = endpoint.drain();
  assert.equal(first.samples.length, 151 * 1024);
  feed(soft, 5); feed(silence, 23);
  assert.deepEqual(endpoint.drain(), [{ type: 'resumed', id: first.id }]);
  feed(silence, 1);
  const [next] = endpoint.drain();
  assert.equal(next.samples.length, 180 * 1024);
  feed(full, 6); feed(silence, 46);
  assert.deepEqual(endpoint.drain(), [{ type: 'resumed', id: next.id }]);
  const complete = endpoint.push(silence);
  assert.equal(complete.length, 233 * 1024);
  assert.deepEqual(complete.subarray(0, 1024), full);
  assert.deepEqual(complete.subarray(151 * 1024, 152 * 1024), soft);
  assert.deepEqual(complete.subarray(185 * 1024, 186 * 1024), full);
  assert.equal(endpoint.completedEarlyId, null, 'speech after both previews needs the complete recording');
});

test('worklet onset and capture boundary accompany the same complete recording', async t => {
  const browser = syntheticBrowser(), controller = new AbortController();
  const audio = await browser.api.openAudio(controller.signal);
  t.after(() => audio.close());
  let receipt;
  audio.listen((_blob, capture) => { receipt = capture; }, () => {});
  for (let i = 0; i < 10; i++) browser.send(0);
  for (let i = 0; i < 10; i++) browser.send(.08);
  for (let i = 0; i < 50; i++) browser.send(0);
  assert.equal(Math.round(receipt.speechOnsetAt), 300, '100 ms of sustained speech after 200 ms of quiet');
  assert.equal(receipt.boundary.reason, 'silence');
  assert.equal(receipt.boundary.sinceFullLevelMs, 1000);
});

test('the real capture adapter stops on overflow, preserves session, rearms wake and ignores stale worklet callbacks', async t => {
  const browser = syntheticBrowser(), phases = [], messages = [];
  let sessions = 0, recognitions = 0, turns = 0, heard = 'avance';
  const conversation = new Conversation({
    openAudio: (signal, onError) => browser.api.openAudio(signal, onError),
    createSession: async () => { sessions++; return { sessionId: 'synthetic-capture-session' }; },
    transcribe: async () => { recognitions++; return heard; }, message: (...args) => messages.push(args),
    turn: async () => { turns++; return { text: '' }; }, wakeAckDelayMs: 0, holdingDelayMs: null
  }, (state, detail) => phases.push([state, detail]));
  t.after(() => conversation.stop());
  await conversation.start({ wakeWord: true, language: 'fr' });
  const session = conversation.session, oldNode = browser.nodes[0], oldCallback = oldNode.port.onmessage, oldEpoch = oldNode.port.epoch;
  for (let i = 0; i < 101; i++) browser.send(.03);
  assert.equal(conversation.state, 'error'); assert.match(phases.at(-1)[1], overflow);
  assert.equal(browser.tracks[0].enabled, false); assert.equal(browser.tracks[0].stopped, true);
  assert.equal(browser.contexts[0].state, 'closed'); assert.equal(oldNode.disconnected, true); assert.equal(oldNode.port.epoch, null);
  assert.equal(conversation.wake.active(), false); assert.equal(conversation.session, session);
  assert.equal(recognitions, 0); assert.equal(turns, 0); assert.deepEqual(messages, []);
  await flush(); assert.equal(browser.tracks.length, 1, 'there is no automatic microphone restart');
  await conversation.start({ wakeWord: true, language: 'fr' });
  assert.equal(sessions, 1); assert.equal(conversation.session, session); assert.equal(browser.tracks.length, 2);
  assert.equal(conversation.state, 'listening'); assert.equal(conversation.wake.active(), false);
  oldCallback({ data: { samples: new Float32Array(1000).fill(.1), epoch: oldEpoch, time: 10 } });
  assert.equal(conversation.state, 'listening', 'a closed capture cannot affect the replacement');
  for (let i = 0; i < 10; i++) browser.send(.03);
  for (let i = 0; i < 50; i++) browser.send();
  await flush();
  assert.equal(recognitions, 1); assert.equal(turns, 0, 'rearming retains wake admission');
  heard = 'Hey Nestor, bonjour';
  for (let i = 0; i < 10; i++) browser.send(.03);
  for (let i = 0; i < 50; i++) browser.send();
  await flush();
  assert.equal(turns, 1); assert.equal(conversation.wake.active(), true);
  conversation.stop(true); assert.equal(conversation.session, session); assert.equal(conversation.wake.active(), false);
  assert.equal(browser.tracks[1].stopped, true);
});

test('a softly withdrawn reminder reaches Family once without saving the speculative request', async t => {
  const { harness } = require('./fixtures/persona-journey.cjs');
  const family = harness({ packId: 'kidx_nestor', backend: 'agentx' });
  const inbox = t.mock.method(require('../../../src/services/ideaInboxService'), 'captureIdea',
    async () => ({ review: 'parent' }));
  const browser = syntheticBrowser();
  const reminder = 'Rappelle-moi de sortir mes mitaines.';
  const withdrawn = reminder + ' Ah non, laisse faire.';
  const submitted = [];
  let prefix, ended;
  // Stand in for STT: the distinctive quieter PCM block represents the last words.
  const recognize = async blob => {
    const samples = new Int16Array(await blob.arrayBuffer(), 44);
    const text = samples.some(sample => sample > 0 && sample < 500) ? withdrawn : reminder;
    if (text === reminder) prefix.resolve(text);
    return { text };
  };
  const conversation = new Conversation({
    openAudio: (signal, onError) => browser.api.openAudio(signal, onError),
    createSession: async () => family.session,
    transcribeEarly: recognize, transcribe: recognize,
    turn: async (_session, text) => {
      submitted.push(text);
      await family.turn(text, 'voice');
      return { text: '' };
    },
    message() {}, transcriptionEnded: () => ended.resolve()
  });
  t.after(() => conversation.stop());
  await conversation.start({ language: 'fr' });
  for (const retract of [false, true]) {
    prefix = Promise.withResolvers();
    ended = Promise.withResolvers();
    browser.send(.04, 160);
    browser.send(0, 500);
    assert.equal(await prefix.promise, reminder);
    assert.equal(inbox.mock.callCount(), retract ? 1 : 0, 'early STT cannot write');
    if (retract) browser.send(.012, 100);
    browser.send(0, 1000);
    await ended.promise;
  }
  assert.deepEqual(submitted, [reminder, withdrawn]);
  assert.equal(family.sent.length, 2);
  assert.equal(inbox.mock.callCount(), 1);
  assert.equal(inbox.mock.calls[0].arguments[0].text, reminder);
  assert.match(family.sent[0].request, /saved in the parent review inbox/);
  assert.doesNotMatch(family.sent[1].request, /saved in the parent review inbox/);
});

async function familyCapture(t, recognize, { family = true, wakeWord = true, language = 'fr' } = {}) {
  const browser = syntheticBrowser(10000), turns = [], clips = [], metrics = [], final = [];
  const answered = Promise.withResolvers();
  const conversation = new Conversation({
    naturalFamilySpeech: family,
    openAudio: (signal, failed) => browser.api.openAudio(signal, failed),
    createSession: async () => ({ defaultLanguage: 'fr' }),
    transcribeEarly: blob => { clips.push((blob.size - 44) / 2); return recognize(clips.length); },
    transcribe: async blob => { final.push((blob.size - 44) / 2); return { text: 'Hey Nestor, texte final.' }; },
    turn: async (_session, text) => { turns.push(text); return { text: '' }; },
    transcriptionEnded: () => { if (turns.length) answered.resolve(); },
    message() {}, timings() {}, transcriptionDone: (_, values) => metrics.push(values)
  });
  t.after(() => conversation.stop());
  await conversation.start({ wakeWord, language });
  browser.send(.05, 420);
  browser.send(0, 200);
  await flush();
  return { ...browser, conversation, clips, turns, metrics, final, answered: answered.promise };
}

test('Family ends a clear question on its covered pause with one recognition and one turn', async t => {
  const text = 'Est-ce que tu peux me montrer une photo de vacances à la plage ?';
  const h = await familyCapture(t, () => ({ text: 'Et Nestor, ' + text }));
  h.send(0, 449); await flush();
  assert.deepEqual(h.turns, []);
  h.send(0, 1); await flush();
  assert.deepEqual(h.turns, [text]);
  assert.deepEqual(h.clips, [620]);
  assert.deepEqual(h.final, []);
  assert.equal(h.metrics[0].silenceMs, 650);
});

test('an unfinished phrase survives a long hesitation, and quiet speech invalidates the first words', async t => {
  const text = 'Hey Nestor, est-ce que tu peux me montrer une';
  const h = await familyCapture(t, n => ({ text: n === 1 ? text + ' euh…' : text + ' photo de vacances à la plage ?' }));
  h.send(0, 1000); await flush();
  assert.deepEqual(h.turns, []);
  h.send(.012, 120); h.send(0, 500); await flush();
  h.send(0, 499); await flush();
  assert.deepEqual(h.turns, []);
  h.send(0, 1); await flush();
  assert.deepEqual(h.turns, ['est-ce que tu peux me montrer une photo de vacances à la plage ?']);
  assert.deepEqual(h.clips, [620, 2240]); assert.deepEqual(h.final, []);
});

test('a short French location fragment can have a false full stop before the next syllable', async t => {
  const full = 'C’était à la montagne, ça ?';
  const h = await familyCapture(t, n => ({ text: n === 1 ? 'C’était à la mer.' : full }), { wakeWord: false });
  h.send(0, 1000); await flush();
  assert.deepEqual(h.turns, []);
  h.send(.04, 250); h.send(0, 200); await flush();
  assert.deepEqual(h.turns, []);
  h.send(0, 800); await flush();
  assert.deepEqual(h.turns, [full]);
  assert.deepEqual(h.clips, [620, 2070]);
  assert.deepEqual(h.final, []);
  assert.equal(h.metrics[0].silenceMs, 1000);
});

test('French pause hints require a complete, unambiguous question or a clear hesitation', () => {
  const question = 'Quelle est la météo pour demain ?';
  const hint = (text, armed = false) => capture.familyPauseMs({ text }, 'fr', armed);
  assert.equal(hint(question), 650);
  assert.equal(hint('Hey Nestor, ' + question, true), 650);
  assert.equal(hint('C’était à la plage, ça ?'), 650);
  assert.equal(hint('C’était'), 1400);
  assert.equal(hint('C’est à la gare.'), 1400);
  assert.equal(hint('C’était au parc.'), 1400);
  assert.equal(hint('C’était à la gare ?'), undefined);
  assert.equal(hint('C’était à la gare centrale.'), undefined);
  assert.equal(hint('C’était au parc.', true), undefined);
  assert.equal(hint('Et Nestor, est-ce que tu peux me montrer une photo de vacances à la plage ?', true), 650);
  for (const fragment of ['Peux-tu me montrer une', 'Quel temps fera-t-il à…', 'La météo pour euh…', 'Je voulais dire heu.']) {
    assert.equal(hint(fragment), 1400, fragment);
  }
  assert.equal(hint(question, true), undefined);
  assert.equal(capture.familyPauseMs(question, 'en', false), undefined);
  assert.equal(capture.familyPauseMs({ text: question, detectedLanguage: 'en' }, 'fr', false), undefined);
  for (const other of ['Hey Nestor', 'Bye-bye Nestor', 'Stop', 'Non non, ' + question, 'Euh quelle heure est-il ?',
    'Rappelle-moi de faire mes devoirs.', 'Comment supprimer un fichier… plutôt un dossier ?',
    'Est-ce que tu peux me montrer une photo ?', 'Quelle heure est-il et quel jour ?', 'Il fait beau.', '']) {
    assert.equal(hint(other), undefined, other);
  }
});

function shortPreview(text, evidence = {}) {
  return { text, detectedLanguage: 'fr', recognition: {
    requestedLanguage: 'fr-en', segments: 1, audioSeconds: 1.1, avgLogProbability: -.4, ...evidence
  } };
}

test('a shorter French follow-up pause needs an unambiguous question and a reliable preview', () => {
  const text = 'Et le lendemain ?', preview = shortPreview(text);
  const hint = value => capture.familyPauseMs(value, 'fr', false, true);
  assert.equal(hint(preview), 650);
  assert.equal(hint(shortPreview('Et après ?', { requestedLanguage: 'fr', audioSeconds: 2, avgLogProbability: -.7 })), 650);
  assert.equal(capture.familyPauseMs(preview, 'fr', false), undefined);
  assert.equal(capture.familyPauseMs(preview, 'fr', true, true), undefined);
  assert.equal(capture.familyPauseMs(preview, 'en', false, true), undefined);
  for (const value of [text, { text }, { ...preview, detectedLanguage: 'en' }, { ...preview, control: 'stop' }]) {
    assert.notEqual(hint(value), 650);
  }
  for (const evidence of [{ requestedLanguage: 'en' }, { segments: 2 }, { audioSeconds: 0 }, { audioSeconds: 2.1 },
    { avgLogProbability: -.71 }, { avgLogProbability: NaN }, { avgLogProbability: undefined }]) {
    assert.notEqual(hint(shortPreview(text, evidence)), 650);
  }
  for (const other of ['Et demain', 'Et demain.', 'Et demain…', 'Et, demain ?', 'Et... après ?', 'Hey Nestor, et demain ?',
    'Et demain ou samedi ?', 'Non, et demain ?', 'Et demain, ajoute un rappel ?', 'Bye bye Nestor ?']) {
    assert.notEqual(hint(shortPreview(other)), 650, other);
  }
});

test('only an active Family follow-up takes the shorter pause in wake and open listening', async t => {
  for (const wakeWord of [false, true]) {
    const first = 'Et le lendemain ?', next = 'Et après ?';
    const h = await familyCapture(t, n => shortPreview(n === 1 ? (wakeWord ? 'Hey Nestor, ' : '') + first : next),
      { wakeWord, language: 'auto' });
    h.send(0, 799); await flush();
    assert.deepEqual(h.turns, []);
    h.send(0, 1); await flush();
    assert.deepEqual(h.turns, [first]);
    await h.answered;
    h.send(.05, 420); h.send(0, 200); await flush();
    h.send(0, 449); await flush();
    assert.deepEqual(h.turns, [first]);
    h.send(0, 1); await flush();
    assert.deepEqual(h.turns, [first, next]);
    assert.deepEqual(h.metrics.map(m => m.silenceMs), [1000, 650]);
    assert.deepEqual(h.clips, [620, 620]);
    assert.deepEqual(h.final, []);
  }
});

test('a soft continuation just before the shorter pause replaces the question and restores the full wait', async t => {
  const h = await familyCapture(t, n => shortPreview(['Bonjour.', 'Et demain ?', 'Et demain matin ?'][n - 1]), { wakeWord: false });
  h.send(0, 800); await h.answered;
  h.send(.05, 420); h.send(0, 200); await flush();
  h.send(0, 440); h.send(.012, 120); h.send(0, 200); await flush();
  h.send(0, 799); await flush();
  assert.deepEqual(h.turns, ['Bonjour.']);
  h.send(0, 1); await flush();
  assert.deepEqual(h.turns, ['Bonjour.', 'Et demain matin ?']);
  assert.equal(h.metrics.at(-1).silenceMs, 1000);
  assert.deepEqual(h.clips, [620, 620, 1380]);
  assert.deepEqual(h.final, []);
});

test('a late preview cannot shorten a later capture, and no surface changes without Family opt-in', async t => {
  const text = 'Hey Nestor, quelle est la météo pour demain ?';
  for (const options of [{ family: false }, { language: 'en' }, { language: 'fr', unaddressed: true }]) {
    const h = await familyCapture(t, () => ({ text: options.unaddressed ? 'Quelle est la météo pour demain ?' : text }), options);
    h.send(0, 799); await flush();
    assert.deepEqual(h.metrics, []);
    h.send(0, 1); await flush();
    assert.equal(h.metrics[0].silenceMs, 1000);
    assert.equal(h.turns.length, options.unaddressed ? 0 : 1);
  }
  const delayed = Promise.withResolvers();
  const h = await familyCapture(t, () => delayed.promise);
  h.send(0, 440); h.send(.012, 100); h.send(0, 500);
  delayed.resolve({ text }); await flush();
  h.send(0, 480); await flush();
  assert.deepEqual(h.turns, []);
  h.send(0, 20); await flush();
  assert.equal(h.metrics[0].silenceMs, 1000);
});

test('the audio clock applies a covered pause at every capture rate and respects custom pauses and interruptions', () => {
  for (const rate of [16000, 44100, 48000]) {
    for (const [configured, interruptible, hint, expected] of [[1000, false, 650, 650], [1000, false, 1400, 1400],
      [1000, false, undefined, 1000], [1500, false, 650, 1500], [400, false, 1400, 400], [1000, true, 650, 250]]) {
      const endpoint = new Endpoint(rate);
      endpoint.listen({ minimumVoiceMs: 100, endSilenceMs: configured, interruptionSilenceMs: 250 },
        { interruptible, progressive: true, onEarly() {}, pauseFor: () => hint });
      endpoint.push(new Float32Array(rate / 5).fill(.04));
      let clip; const silence = new Float32Array(128);
      for (let i = 0; i < rate * 2 && !clip; i += silence.length) clip = endpoint.push(silence);
      assert.ok(clip);
      assert.ok(endpoint.completedSilenceMs >= expected && endpoint.completedSilenceMs < expected + 128000 / rate);
    }
  }
});
