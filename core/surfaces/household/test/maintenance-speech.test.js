'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { maintenanceMessages } = require('../../../src/services/conversations/familyHandoff');
const { maintenanceSpeech, noticeFile } = require('../maintenance-speech');
const { createSpeechLadder } = require('../../../public/js/voice/speech-ladder');

const text = maintenanceMessages.fr;
const file = noticeFile('fr', text);
const wav = Buffer.concat([Buffer.from('RIFF0000WAVE'), Buffer.alloc(60)]);
const request = { language: 'fr', text, choices: [{}] };
const live = () => new AbortController().signal;
const offline = async () => { throw new Error('offline'); };
const audio = bytes => new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } });

test('only current stock notices in regular, bounded files are advertised', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, noticeFile('fr', text + '!')), wav);
  assert.equal(maintenanceSpeech(root), undefined);
  const target = path.join(root, file);
  fs.writeFileSync(target, wav);
  fs.symlinkSync(target, path.join(root, noticeFile('en', maintenanceMessages.en)));
  assert.deepEqual(maintenanceSpeech(root), { fr: { text, file } });
  fs.truncateSync(target, 512 * 1024 + 1);
  assert.equal(maintenanceSpeech(root), undefined);
  fs.truncateSync(target, 0);
  assert.equal(maintenanceSpeech(root), undefined);
});

async function setup(options = {}) {
  const fetched = [];
  const ladder = createSpeechLadder({ maintenance: { fr: { file, text } }, request: offline,
    fetchAudio: async (url, init) => { fetched.push([url, init]); return audio(wav); },
    deviceVoice: () => true, ...options });
  await new Promise(resolve => setImmediate(resolve));
  return { ...ladder, fetched };
}

test('a single preloaded notice bridges a speech outage before device speech', async () => {
  const ladder = await setup();
  assert.deepEqual(ladder.fetched, [['/assets/household/sounds/' + file, { mode: 'same-origin', redirect: 'error' }]]);
  const clip = await ladder.speak(request, live());
  assert.equal(clip.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(Buffer.from(await clip.arrayBuffer()), wav);
  const fallback = await ladder.speak({ ...request, after: clip }, live());
  assert.equal(fallback.browserSpeech.text, text);
  await assert.rejects(ladder.speak({ ...request, after: fallback }, live()), /unavailable/);
  for (const other of [{ text: text + ' Merci.' }, { language: 'en' }]) {
    assert.ok((await ladder.speak({ ...request, ...other }, live())).browserSpeech);
  }
  assert.equal(ladder.fetched.length, 1);
});

test('live speech wins and access refusals and cancellation remain terminal', async () => {
  const voice = new Response('audio');
  const ladder = await setup({ request: async () => voice });
  assert.equal(await ladder.speak(request, live()), voice);
  const next = await ladder.speak({ ...request, after: voice }, live());
  assert.deepEqual(Buffer.from(await next.arrayBuffer()), wav);
  for (const status of [400, 401, 403, 413]) {
    const denied = await setup({ request: async () => new Response(null, { status }) });
    await assert.rejects(denied.speak(request, live()), { status });
  }
  const cancelled = await setup();
  await assert.rejects(cancelled.speak(request, AbortSignal.abort()), /offline/);
});

test('unknown filenames, unavailable or malformed recordings never delay device speech', async () => {
  for (const options of [{ maintenance: { fr: { file: '../other.wav', text } } },
    { fetchAudio: offline }, { fetchAudio: async () => audio(Buffer.alloc(200)) },
    { fetchAudio: async () => audio(Buffer.alloc(512 * 1024 + 1)) },
    { fetchAudio: () => new Promise(() => {}) }]) {
    const ladder = await setup(options);
    assert.deepEqual(ladder.fetched, []);
    assert.ok((await ladder.speak(request, live())).browserSpeech);
  }
});
