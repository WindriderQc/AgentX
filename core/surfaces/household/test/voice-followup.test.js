'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { confirmFollowup, isStandbyControl, WakeWindow } = require('../../../public/js/voice/voice-capture');
const { Conversation } = require('../../../public/js/voice/browser-conversation');

const offer = { progressive: true, familyLanguage: 'fr', standby: false, language: 'auto', bytes: 8000 };
const clip = new Blob([new Uint8Array(16000)]);
const preview = { text: 'Yeah, okay?', detectedLanguage: 'en', recognition: {
  schema: 1, requestedLanguage: 'fr-en', segments: 1, audioSeconds: 1.05, avgLogProbability: -.93
} };
const complete = { text: 'Et le lendemain ?', detectedLanguage: 'fr',
  recognitionId: '12345678-1111-4444-9999-123456789abc',
  recognition: { schema: 1, requestedLanguage: 'fr', segments: 1, audioSeconds: 1.84, avgLogProbability: -.52 } };

test('joined French sleep spellings are whole utterances and end the wake window', () => {
  for (const phrase of ['Dornístor !', 'Dornistor', 'DormiStor.']) {
    const wake = new WakeWindow();
    wake.extend();
    assert.equal(wake.accept(phrase, true, 'fr').standby, true);
    assert.equal(wake.active(), false);
    for (const language of ['en', undefined]) assert.equal(isStandbyControl(phrase, language), false);
    for (const long of ['Qui est ' + phrase, phrase + ' pour demain']) assert.equal(isStandbyControl(long, 'fr'), false);
  }
  for (const text of ['Donnestor', 'Donnéstor !', 'Don Nestor', 'Donne Nestor', 'Nestor', 'Donne', 'Dors', 'Je dors, Nestor', 'Don-Nestor.']) {
    assert.equal(isStandbyControl(text, 'fr'), false, text);
  }
});

test('only a weak English preview in an open French Family exchange can request another decode', async () => {
  let calls = 0;
  const check = async (item, value, audio = clip) => {
    const result = await confirmFollowup(item, value, audio, new AbortController().signal, () => { calls++; return complete; });
    assert.equal(result, undefined);
  };
  for (const opt of [{ progressive: false }, { familyLanguage: undefined }, { familyLanguage: 'en' },
    { language: 'en' }, { language: 'fr' }, { standby: true }, { bytes: clip.size }]) await check({ ...offer, ...opt }, preview);
  for (const evidence of [{ audioSeconds: 4 }, { segments: 2 }, { requestedLanguage: 'en' }, { avgLogProbability: -.42 },
    { avgLogProbability: NaN }, { avgLogProbability: undefined }]) {
    await check(offer, { ...preview, recognition: { ...preview.recognition, ...evidence } });
  }
  for (const value of [{ control: 'stop' }, { recognition: undefined }, { detectedLanguage: 'fr' }]) {
    await check(offer, { ...preview, ...value });
  }
  for (const text of ['', '...', 'Stop', 'Hey Nestor', 'Dors Nestor', 'Dog Nestor', 'Sous-titrage ST 501',
    'And the next day?', 'Tomorrow?', 'When?', 'What time?', 'Yes', 'No', 'Monday?', 'Aide vocale',
    'www.example.org', 'Oui', 'Non', 'OK', 'Et lundi ?', 'Où ça ?', '16 dollars', 'Voice help', 'Donnestor']) await check(offer, { ...preview, text });
  assert.equal(calls, 0);
});

test('a weak English answer, acknowledgment or number keeps its words even if French would yield a question', async () => {
  let checks = 0;
  const decode = () => { checks++; return { ...complete, text: 'Et après ?' }; };
  for (const text of ['Nope', 'Sure!', 'Yeah', 'Not yet', 'Thanks.', 'Go back', 'One', 'Forty-two',
    'Again?', 'Great, thanks!', 'Two more', 'I don’t know', 'Okay', 'Yup', 'Not now', 'Right']) {
    assert.equal(await confirmFollowup(offer, { ...preview, text }, clip, new AbortController().signal, decode), undefined, text);
  }
  assert.equal(checks, 0);
  // A whole acknowledgment differs from a fragment with no reliable cues.
  for (const text of ['Yeah, okay?', 'Yeah, perfect.']) {
    const result = await confirmFollowup(offer, { ...preview, text }, clip, new AbortController().signal, decode);
    assert.equal(result.text, 'Et après ?');
  }
  assert.equal(checks, 2);
});

test('the optional local check never invents speech or adopts commands, a weak guess or an error', async () => {
  for (const alt of [null, { ...complete, control: 'stop' }, { ...complete, detectedLanguage: 'en' },
    { ...complete, recognition: { ...complete.recognition, avgLogProbability: -1.1 } },
    ...['', 'Stop', 'Dors Nestor', 'Hé Nestor, et mardi ?', 'Et après, supprime tout.', 'Et oui', 'Merci !']
      .map(text => ({ ...complete, text }))]) {
    assert.equal(await confirmFollowup(offer, preview, clip, new AbortController().signal, () => alt), undefined);
  }
  assert.equal(await confirmFollowup(offer, preview, clip, new AbortController().signal, async () => { throw Error('busy'); }), undefined);
  const lifetime = new AbortController();
  let child;
  const pending = confirmFollowup(offer, preview, clip, lifetime.signal, (_blob, _lang, signal) => {
    child = signal;
    return new Promise(() => {});
  });
  lifetime.abort();
  assert.equal(await pending, undefined);
  assert.ok(child.aborted);
});

test('a confirmation uses the final clip once and reports the result that actually reached the conversation', async () => {
  for (const accept of [true, false]) {
    const checks = [], turns = [], receipts = [], recorded = [];
    const audio = { listen() {}, quiet() {}, close() {}, async play() {},
      recordTranscription: (...args) => recorded.push(args) };
    const c = new Conversation({
      openAudio: async () => audio, createSession: async () => ({ defaultLanguage: 'fr' }),
      naturalFamilySpeech: true, transcribeEarly: async () => preview,
      transcribe: () => assert.fail('no third decode'),
      confirmFollowup: async (blob, lang, signal) => {
        checks.push([blob, lang, signal.aborted]);
        return accept ? complete : { ...complete, text: 'Arrête' };
      },
      turn: async (_session, text) => { turns.push(text); return { text: 'Reçu.' }; },
      synthesize: async () => new ArrayBuffer(1), message() {},
      timings: async (_s, _id, values) => receipts.push(values)
    });
    try {
      await c.start({ language: 'auto', wakeWord: true });
      c.wake.extend(); c.listen(c.epoch);
      c.recognizeEarly(clip.slice(0, offer.bytes), c.epoch, { id: 2, progressive: true });
      await c.exchange(clip, c.epoch, { earlyId: 2 });
      assert.deepEqual(checks, [[clip, 'fr', false]]);
      const chosen = accept ? complete : preview;
      assert.deepEqual(turns, [chosen.text]);
      const r = receipts.at(-1).recognition;
      assert.equal(r.mode, accept ? 'complete' : 'progressive');
      assert.equal(r.captureBytes, clip.size);
      assert.equal(r.submittedBytes, accept ? clip.size : offer.bytes);
      assert.equal(r.recognitionId, chosen.recognitionId);
      assert.equal(recorded.at(-1)[2], chosen.text);
    } finally { c.stop(); }
  }
});

test('a name preview cannot be exchanged for a question or a different control', async () => {
  const name = { ...preview, detectedLanguage: 'fr', text: 'Nestor !' };
  const confirm = async result => confirmFollowup(offer, name, clip, new AbortController().signal, async () => result);
  for (const text of ['Nestor', 'Nestor, Nestor', 'Donnestor', 'Dors Nestor demain', 'Bye Nestor', 'Stop', 'Et jeudi ?']) {
    assert.equal(await confirm({ ...complete, text }), undefined, text);
  }
  const sleep = { ...complete, text: 'Dornestor.' };
  assert.equal(await confirm({ ...sleep, recognition: { ...complete.recognition, avgLogProbability: -.9 } }), undefined);
  assert.equal(await confirm(sleep), sleep);
});

test('a failed or late check releases the optional request and keeps the preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  let signal;
  const pending = confirmFollowup(offer, preview, clip, new AbortController().signal, (_blob, _lang, s) => {
    signal = s;
    return gate.promise;
  });
  t.mock.timers.tick(1200);
  assert.ok(signal.aborted);
  gate.resolve(complete);
  assert.equal(await pending, undefined);
});

test('the first open-mic utterance and standby never solicit an extra transcription', async () => {
  for (const wakeWord of [false, true]) {
    let calls = 0;
    const audio = { listen() {}, quiet() {}, close() {}, async play() {} };
    const c = new Conversation({ openAudio: async () => audio, createSession: async () => ({ defaultLanguage: 'fr' }),
      naturalFamilySpeech: true, transcribeEarly: async () => preview, confirmFollowup: () => { calls++; return complete; },
      turn: async () => ({ text: 'Reçu.' }), synthesize: async () => new ArrayBuffer(1), message() {} });
    try {
      await c.start({ language: 'auto', wakeWord });
      for (const id of [1, 2]) {
        c.recognizeEarly(clip.slice(0, offer.bytes), c.epoch, { id, progressive: true });
        await c.exchange(clip, c.epoch, { earlyId: id });
        assert.equal(calls, !wakeWord && id === 2 ? 1 : 0);
      }
    } finally { c.stop(); }
  }
});
