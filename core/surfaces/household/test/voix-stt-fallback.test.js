'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVoixUpstream } = require('../../../src/services/voice/voix-upstream');
const { createVoiceTransport, getVoiceUpstream } = require('../../../src/services/voice/transport');
const { registerTranscriptionProxy } = require('../../../src/services/voice/voix-transcription');
const { create } = require('../../../public/js/voice/voice-transport');
const { observe, composeNotice } = require('../public/voix-upstream-notice');
const NestorSpeech = require('../../../public/js/voice/speech-language');

const primary = 'http://primary.test', peer = 'http://recognition.test', backup = 'http://full.test';
const transcript = '/v1/audio/transcriptions', controls = transcript + '/controls';
const post = { method: 'POST', body: Buffer.from('synthetic') };
const tick = () => new Promise(resolve => setImmediate(resolve));
const unavailable = (status = 503) => new Response('', { status });
const success = () => Response.json({ text: 'ok' });
const selector = (extras = {}) => createVoixUpstream({
  primaryUrl: () => primary, fallbackUrl: () => '', sttFallbackUrl: () => peer,
  fetchImpl: () => assert.fail('unexpected probe'), ...extras
});

for (const route of [transcript, controls]) {
  test('Household reuses the normalized multipart, caps the primary wait and labels ' + route, async t => {
    const old = process.env.VOIX_SPOKEN_CONTROLS_ENABLED;
    t.after(() => { if (old === undefined) delete process.env.VOIX_SPOKEN_CONTROLS_ENABLED; else process.env.VOIX_SPOKEN_CONTROLS_ENABLED = old; });
    process.env.VOIX_SPOKEN_CONTROLS_ENABLED = String(route === controls);
    const calls = [], body = Buffer.from('normalized'), type = 'multipart/form-data; boundary=test';
    let handler, normalized = 0;
    registerTranscriptionProxy({ post: (_path, _parser, fn) => { handler = fn; } }, {
      express: { raw: () => null }, upstream: selector(), timeoutMs: () => 120000,
      normalizeMultipart: () => { normalized++; return body; },
      fetchWithTimeout: async (url, options, ms) => {
        calls.push([url, options, ms]);
        return url.startsWith(primary) ? unavailable() : success();
      },
      fail: () => assert.fail('unexpected proxy failure')
    });
    const res = { status(code) { this.code = code; return this; }, set(headers) { this.headers = headers; return this; }, send(value) { this.value = value; } };
    await handler({ body: post.body, get: () => type }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(JSON.parse(res.value), { text: 'ok' });
    assert.equal(res.headers['X-Voix-Upstream'], 'stt-fallback');
    assert.deepEqual(calls.map(([url, , ms]) => [url, ms]), [[primary + route, 8000], [peer + route, 120000]]);
    assert.equal(normalized, 1);
    for (const [, options] of calls) {
      assert.equal(options.method, 'POST');
      assert.equal(options.body, body);
      assert.equal(options.headers['Content-Type'], type);
    }
  });
}

test('only the two POST paths reach the recognition peer even when all endpoints fail', async () => {
  const calls = [];
  const transport = createVoiceTransport({ baseUrl: primary, sttFallbackUrl: peer, fetchImpl: async url => {
    calls.push(url); return unavailable();
  } });
  await transport.request(controls, post);
  await transport.request(transcript, post);
  await transport.request(transcript);
  await transport.request(controls, { method: 'GET' });
  const paths = ['/api/tts', '/api/tts/stream', '/api/voices', '/api/stt/warm', '/assets/voice-audio.js',
    '/config', '/sessions', '/health', transcript + '/other', transcript + '?test', '/api/transcriptions'];
  for (const path of paths) await transport.request(path, post);
  assert.deepEqual(calls, [primary + controls, peer + controls, peer + transcript,
    primary + transcript, primary + controls, ...paths.map(path => primary + path)]);
});

test('a dedicated peer wins over the general backup only for recognition, without a healthy-path probe', async () => {
  const calls = [];
  const transport = createVoiceTransport({ baseUrl: primary, fallbackUrl: backup, sttFallbackUrl: peer,
    fetchImpl: async url => { calls.push(url); return url.startsWith(primary) ? unavailable() : success(); } });
  await transport.request(transcript, post);
  await transport.request('/api/tts', post);
  assert.deepEqual(calls, [primary + transcript, peer + transcript, primary + '/health', backup + '/api/tts']);
  const state = await transport.upstream.status();
  assert.equal(state.active, 'fallback');
  assert.equal(state.stt.active, 'stt-fallback');
  assert.doesNotMatch(JSON.stringify(state), /\.test/);
});

test('the ordinary selector is unchanged without a distinct recognition peer', async () => {
  for (const url of ['', primary + '/']) {
    const upstream = selector({ sttFallbackUrl: () => url });
    const result = await upstream.send(transcript, async (url, limit) => {
      assert.equal(url, primary + transcript); assert.equal(limit, undefined);
      return unavailable();
    }, post);
    assert.equal(result.response.status, 503);
    assert.equal(result.upstream, 'primary');
    assert.equal((await upstream.status()).stt, undefined);
  }
});

test('only transport errors, broken success bodies, timeouts and 502/503/504 get one retry', async () => {
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('disconnected')); } }));
  for (const failure of [502, 503, 504, new TypeError('network'), new DOMException('timeout', 'TimeoutError'), broken()]) {
    const calls = [];
    const result = await selector().send(controls, async url => {
      calls.push(url);
      if (url.startsWith(peer)) return unavailable(503);
      if (failure instanceof Error) throw failure;
      return typeof failure === 'number' ? unavailable(failure) : failure;
    }, post);
    assert.deepEqual(calls, [primary + controls, peer + controls]);
    assert.equal(result.response.status, 503);
    assert.equal(result.upstream, 'stt-fallback');
  }
  for (const status of [400, 401, 403, 404, 413, 429, 499, 500, 501]) {
    const upstream = selector(), calls = [];
    const result = await upstream.send(transcript, async url => { calls.push(url); return unavailable(status); }, post);
    assert.deepEqual(calls, [primary + transcript]);
    assert.equal(result.response.status, status);
    assert.equal((await upstream.status()).stt.active, 'primary');
  }
});

test('a cancelled request never starts the peer or changes routing', async () => {
  for (const error of [new DOMException('cancelled', 'AbortError'), unavailable(), new TypeError('closed')]) {
    const upstream = selector(), calls = [];
    const result = upstream.send(transcript, async url => {
      calls.push(url);
      if (error instanceof Error) throw error;
      return error;
    }, { method: 'POST', canRetry: () => error.name === 'AbortError' });
    if (error instanceof Error) await assert.rejects(result, error);
    else assert.equal((await result).response.status, 503);
    assert.deepEqual(calls, [primary + transcript]);
    assert.equal((await upstream.status()).stt.active, 'primary');
  }
});

test('only two consecutive spaced decoder checks restore future requests without replaying a turn', async () => {
  let now = 1000, failed = false;
  const checks = [], calls = [], health = [true, false, true, true];
  const upstream = selector({ now: () => now, fetchImpl: async url => {
    checks.push(url);
    return Response.json({ status: 'ok', recognition: { available: health.shift() } });
  } });
  const send = () => upstream.send(controls, async url => {
    calls.push(url);
    return failed && url.startsWith(primary) ? unavailable() : success();
  }, post);
  assert.deepEqual(await (await send()).response.json(), { text: 'ok' });
  failed = true;
  assert.equal((await send()).upstream, 'stt-fallback');
  failed = false;
  now += 14999;
  assert.equal((await send()).upstream, 'stt-fallback');
  assert.equal(checks.length, 0);
  now++;
  for (const count of [1, 0, 1, 2]) {
    const [a, b] = await Promise.all([send(), send()]);
    assert.equal(a.upstream, 'stt-fallback'); assert.equal(b.upstream, 'stt-fallback');
    await tick();
    const state = await upstream.status();
    assert.equal(state.active, 'primary');
    assert.equal(state.stt.recoveryProbes, count);
    assert.equal(state.stt.primaryHealthy, count === 2);
    assert.equal(state.stt.active, count === 2 ? 'primary' : 'stt-fallback');
    now += 15000;
  }
  assert.equal((await send()).upstream, 'primary');
  assert.deepEqual(checks, Array(4).fill(primary + '/health'));
  assert.deepEqual(calls, [primary + controls, primary + controls, ...Array(10).fill(peer + controls), primary + controls]);
});

test('a GPU-only primary can recover on one real utterance after backoff without warmup', async () => {
  let now = 1000, finish, ready = false;
  const calls = [], probes = [];
  const recognition = { available: false, degraded: true, cpu_fallback_enabled: false, retrying: false, retry_after_seconds: 30 };
  const upstream = selector({ now: () => now, fetchImpl: async url => {
    probes.push(url);
    return Response.json({ recognition: ready ? { available: true } : recognition });
  } });
  const send = () => upstream.send(transcript, async url => {
    calls.push(url);
    if (url.startsWith(peer) || ready) return success();
    if (calls.length === 1) return unavailable();
    return new Promise(resolve => { finish = resolve; });
  }, post);
  const check = async () => {
    now += 15000;
    await upstream.status();
    await tick();
    return (await upstream.status()).stt;
  };
  assert.equal((await send()).upstream, 'stt-fallback');
  await check();
  recognition.retry_after_seconds = 0;
  await check();
  assert.equal((await send()).upstream, 'stt-fallback');
  recognition.retrying = true;
  await check();
  recognition.retrying = false;
  await check();
  assert.equal((await send()).upstream, 'stt-fallback');
  assert.equal((await check()).primaryHealthy, false);
  assert.deepEqual(probes, Array(5).fill(primary + '/health'));
  assert.deepEqual(calls, [primary + transcript, peer + transcript, peer + transcript, peer + transcript]);
  const failedTrial = send();
  await tick();
  assert.equal(calls.at(-1), primary + transcript);
  finish(unavailable());
  assert.equal((await failedTrial).upstream, 'stt-fallback');
  await check();
  assert.equal((await send()).upstream, 'stt-fallback');
  assert.equal(calls.at(-1), peer + transcript);
  await check();
  const trial = send();
  await tick();
  assert.equal(calls.at(-1), primary + transcript);
  assert.equal((await send()).upstream, 'stt-fallback');
  ready = true;
  finish(success());
  assert.equal((await trial).upstream, 'primary');
  assert.equal((await check()).active, 'stt-fallback');
  assert.equal((await check()).active, 'primary');
  assert.equal((await send()).upstream, 'primary');
});

test('the instance restores the primary in silence while the original peer request stays on that peer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const [key, value] of Object.entries({ VOIX_BASE_URL: primary, VOIX_STT_FALLBACK_URL: peer, VOIX_FALLBACK_URL: '' })) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const checks = [], calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    checks.push([url, Date.now()]);
    return Response.json({ recognition: { available: true } });
  });
  const upstream = getVoiceUpstream();
  let finish;
  const first = upstream.send(controls, async url => {
    calls.push(url);
    if (url === primary + controls) return unavailable();
    return new Promise(resolve => { finish = resolve; });
  }, post);
  await tick();
  assert.deepEqual(calls, [primary + controls, peer + controls]);
  t.mock.timers.tick(14999); await tick(); assert.deepEqual(checks, []);
  t.mock.timers.tick(1); await tick();
  t.mock.timers.tick(15000); await tick();
  t.mock.timers.tick(600000); await tick();
  assert.deepEqual(checks, [[primary + '/health', 16000], [primary + '/health', 31000]], 'idle recovery stops after two confirmations');
  const next = await upstream.send(controls, async url => { calls.push(url); return success(); }, post);
  assert.equal(next.upstream, 'primary');
  finish(success());
  assert.equal((await first).upstream, 'stt-fallback');
  assert.deepEqual(calls, [primary + controls, peer + controls, primary + controls]);
  assert.equal((await upstream.status()).stt.active, 'primary');

  // Disabling the peer must also suppress the next pending check.
  await upstream.send(transcript, async url => url.startsWith(primary) ? unavailable() : success(), post);
  delete process.env.VOIX_STT_FALLBACK_URL;
  t.mock.timers.tick(15000); await tick();
  assert.equal(checks.length, 2);
});

test('an extension or injected client never polls in silence', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const probes = [];
  const fetchImpl = async url => { probes.push(url); return success(); };
  t.mock.method(globalThis, 'fetch', fetchImpl);
  for (const injected of [true, false]) {
    const upstream = getVoiceUpstream({ baseUrl: primary, sttFallbackUrl: peer, ...(injected && { fetchImpl }) });
    await upstream.send(transcript, async url => url.startsWith(primary) ? unavailable() : success(), post);
  }
  t.mock.timers.tick(15000); await tick();
  assert.deepEqual(probes, []);
});

test('the browser keeps its recognition notice through synthesis and discards stale initial status', async () => {
  let state = {}, active = 'stt-fallback';
  const api = create({ env: { FormData, NestorSpeech }, onUpstream: (value, channel) => { state = observe(state, value, channel); },
    fetchImpl: async url => Response.json({ text: 'ok' }, { headers: { 'X-Voix-Upstream': url.endsWith('transcribe') ? active : 'primary' } }) });
  assert.equal((await api.transcribe(new Blob([]), 'fr')).usedUpstream, 'stt-fallback');
  await api.requestSpeech({ text: 'ok', language: 'fr', choice: {} });
  state = observe(state, { active: 'primary', stt: { active: 'primary' } });
  assert.match(composeNotice('', state, 'fr'), /Reconnaissance vocale de secours/);
  assert.match(composeNotice('', state, 'en'), /Backup speech recognition/);
  active = 'primary';
  await api.transcribe(new Blob([]), 'fr');
  assert.equal(composeNotice('', state, 'fr'), '');
});
