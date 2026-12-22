'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecognitionCounts } = require('../recognition-counts');
const { registerTranscriptionProxy } = require('../../../src/services/voice/voix-transcription');
const Transport = require('../../../public/js/voice/voice-transport');

test('bursts report only fixed categories and reset after one window, without keeping request data', () => {
  const timers = [], logs = [];
  const observe = createRecognitionCounts({
    logger: { info: (...args) => logs.push(args) },
    schedule: (cb, ms) => { assert.equal(ms, 60000); timers.push(cb); return { unref() {} }; }
  });
  const add = (label, length = 100) => observe({
    get: key => key === 'X-AgentX-Recognition' ? label : 'private',
    body: { length }, familyDevice: label === 'family-standby-preview' ? { label: 'private' } : null
  });
  for (let i = 0; i < 11; i++) add('personal-final');
  timers.shift()();
  assert.deepEqual(logs, []);
  for (let i = 0; i < 8; i++) add('family-standby-preview');
  for (const label of ['family-final', 'private', '__proto__', undefined]) add(label);
  assert.equal(timers.length, 1);
  timers.shift()();
  assert.deepEqual(logs, [['VoiX transcription burst', {
    windowSeconds: 60, uploads: 12, uploadMiB: 0, familyDevice: 8,
    sources: { 'family-standby-preview': 8, 'family-final': 1, other: 3 }
  }]]);
  add('family-preview', 16 * 1024 * 1024);
  timers.shift()();
  assert.equal(logs[1][1].uploads, 1);
  assert.equal(logs[1][1].uploadMiB, 16);
});

test('a preview tag reaches Core once, stays out of the decoder and cannot prevent transcription', async () => {
  let handle, decodes = 0;
  const uploads = [];
  registerTranscriptionProxy({ post: (_path, _raw, handler) => { handle = handler; } }, {
    express: { raw: () => {} }, normalizeMultipart: body => body, timeoutMs: () => 5000,
    observeUpload: req => {
      uploads.push(req.get('X-AgentX-Recognition'));
      throw Error('telemetry unavailable');
    },
    upstream: { send: async (_path, send) => ({ upstream: 'primary', response: await send('local') }) },
    fetchWithTimeout: async (_url, options) => {
      decodes++;
      assert.equal(new Headers(options.headers).has('X-AgentX-Recognition'), false);
      return Response.json({ text: 'ok' });
    },
    fail: (_res, _code, message) => assert.fail(message)
  });
  let label;
  const transport = Transport.create({
    recognitionSource: 'family-final',
    env: { FormData, NestorSpeech: require('../../../public/js/voice/speech-language') },
    fetchImpl: async (_url, options) => {
      const headers = new Headers(options.headers);
      label = headers.get('X-AgentX-Recognition');
      return handle({ get: key => headers.get(key), body: Buffer.from(await options.body.get('file').arrayBuffer()) },
        { status() { return this; }, set() { return this; }, send: bytes => new Response(bytes) });
    }
  });
  const result = await transport.transcribe(new Blob(['test']), 'fr', new AbortController().signal, 'family-standby-preview');
  assert.equal(label, 'family-standby-preview');
  assert.equal(result.text, 'ok');
  await transport.transcribe(new Blob(['test']), 'fr', new AbortController().signal);
  assert.deepEqual(uploads, ['family-standby-preview', 'family-final']);
  assert.equal(decodes, 2);
});

test('only personal player uploads receive the current tool vocabulary, never arbitrary hints', async () => {
  let handle;
  const forwarded = [];
  registerTranscriptionProxy({ post: (_path, _raw, handler) => { handle = handler; } }, {
    express: { raw: () => {} }, normalizeMultipart: body => body, timeoutMs: () => 5000,
    upstream: { send: async (_path, send) => ({ upstream: 'primary', response: await send('local') }) },
    fetchWithTimeout: async (_url, options) => {
      const headers = new Headers(options.headers);
      assert.equal(headers.has('X-AgentX-Recognition-Context'), false);
      forwarded.push([headers.get('X-AgentX-Video-Actions'), headers.get('X-AgentX-Video-Vocabulary')]);
      return Response.json({ text: 'ok' });
    },
    fail: (_res, _code, message) => assert.fail(message)
  });
  let enabled = true, familyDevice;
  const transport = Transport.create({
    recognitionSource: 'personal-final', videoPlayer: () => enabled,
    env: { FormData, NestorSpeech: require('../../../public/js/voice/speech-language') },
    fetchImpl: async (_url, options) => {
      const headers = new Headers(options.headers);
      headers.set('X-AgentX-Video-Actions', 'untrusted');
      headers.set('X-AgentX-Video-Vocabulary', 'untrusted');
      return handle({ get: key => headers.get(key), familyDevice, body: Buffer.from('test') },
        { status() { return this; }, set() { return this; }, send: bytes => new Response(bytes) });
    }
  });
  const upload = source => transport.transcribe(new Blob(['test']), 'fr', undefined, source);
  await upload();
  await upload('personal-preview');
  await upload('family-preview');
  familyDevice = {};
  await upload();
  familyDevice = null;
  enabled = false;
  await upload();
  const actions = require('../../../src/services/presentationControl').playerActions.join(',');
  const vocabulary = 'pause,continue,monte,le,son,baisse,coupe,remets,recule,de,secondes,avance';
  assert.deepEqual(forwarded, [[actions, vocabulary], [actions, vocabulary], [null, null], [null, null], [null, null]]);
});
