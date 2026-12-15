'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Transport = require('../../../public/js/voice/voice-transport');
const NestorSpeech = require('../../../public/js/voice/speech-language');

function adapter(fetchImpl, onUpstream) {
  return Transport.create({ env: { FormData, NestorSpeech }, fetchImpl, onUpstream });
}

test('recognition sends the original WAV and the Core language contract, and returns metadata from that response', async () => {
  const wav = new Blob([Uint8Array.of(0, 1, 255, 3)], { type: 'audio/wav' });
  const seen = [], used = [];
  const api = adapter(async (url, options) => {
    seen.push({ url, options });
    return Response.json({ data: { text: 'Oui.', effectiveModel: 'decoder' } }, { headers: { 'X-Voix-Upstream': 'fallback' } });
  }, value => used.push(value));
  const signal = new AbortController().signal;
  for (const [input, expected] of [['fr','fr'], ['en','en'], ['auto','fr-en']]) {
    assert.deepEqual(await api.transcribe(wav, input, signal), { text: 'Oui.', effectiveModel: 'decoder', usedUpstream: 'fallback' });
    const { url, options } = seen.at(-1);
    assert.equal(url, '/api/voix/transcribe');
    assert.equal(options.method, 'POST'); assert.equal(options.credentials, 'same-origin');
    assert.equal(options.signal, signal);
    assert.deepEqual([...options.body.keys()], ['file', 'language']);
    assert.equal(options.body.get('language'), expected);
    assert.deepEqual(await options.body.get('file').arrayBuffer(), await wav.arrayBuffer());
  }
  assert.deepEqual(used, ['fallback','fallback','fallback']);
});

test('a busy decoder carries Core status, error code and retry delay; a late cancelled decode has no effect', async () => {
  const signal = new AbortController();
  const wav = new Blob([]);
  const busy = adapter(async () => Response.json({ error: 'Busy', code: 'STT_BUSY' }, { status: 503, headers: { 'Retry-After': '2' } }));
  await assert.rejects(busy.transcribe(wav, 'auto', signal.signal), { message: 'Busy', status: 503, code: 'STT_BUSY', retryAfterMs: 2000 });
  const late = adapter(async () => {
    signal.abort();
    return Response.json({ data: { text: 'stale' } }, { headers: { 'X-Voix-Upstream': 'primary' } });
  }, () => assert.fail('late upstream notice'));
  await assert.rejects(late.transcribe(wav, 'en', signal.signal), { name: 'AbortError' });
});

test('synthesis forwards native voice defaults and the abort signal; warmup sends no audio or model hint', async () => {
  const inputs = [], used = [];
  const stream = new Response('stream', { headers: { 'X-Voix-Upstream': 'primary' } });
  const api = adapter(async (url, options) => { inputs.push({ url, options }); return stream; }, value => used.push(value));
  const signal = new AbortController().signal;
  const result = await api.requestSpeech({ text: 'Bonsoir.', language: 'fr', choice: { provider: 'kokoro', native_defaults: true } }, signal);
  assert.equal(result, stream);
  assert.deepEqual(used, ['primary']);
  assert.equal(inputs[0].options.signal, signal);
  assert.equal(inputs[0].url, '/api/voix/synthesize/stream');
  assert.deepEqual(JSON.parse(inputs[0].options.body), { text: 'Bonsoir.', language: 'fr', tts_provider: 'kokoro', voice: '', native_defaults: true });
  await api.warm(signal);
  assert.deepEqual(inputs[1], { url: '/api/voix/warm', options: { method: 'POST', credentials: 'same-origin', signal } });
});
