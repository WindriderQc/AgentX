'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Decoder, Player, Speech } = require('../app/web/voice-audio.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const meta = { type: 'meta', protocol: 'voix-pcm-v1', encoding: 'f32le', channels: 1, sample_rate: 24000, provider: 'voxcpm', voice: 'nestor-a', language: 'fr' };
const frame = (sequence = 1) => ({ type: 'audio', sequence, samples: 2400, pcm: Buffer.from(new Float32Array(2400).fill(.2).buffer).toString('base64') });
const done = { type: 'done', frames: 1, samples: 2400 };
function stream() {
  let controller, cancelled = false;
  const body = new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled = true; } });
  return { response: new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } }),
    send: event => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n')),
    close: () => controller.close(), cancelled: () => cancelled };
}
class Context {
  constructor() { this.nodes = []; this.state = 'running'; this.currentTime = 0; this.destination = {}; }
  async resume() {} async close() { this.state = 'closed'; }
  createBuffer(_channels, length, sampleRate) { return { duration: length / sampleRate, sampleRate, copyToChannel() {} }; }
  createBufferSource() {
    const node = { playbackRate: { value: 1 }, connections: [], connect(...args) { this.connections.push(args); }, disconnect() {},
      start(at) { this.at = at; }, stop() { this.stopped = true; this.onended?.(); } };
    this.nodes.push(node); return node;
  }
}
test('PCM decoder rejects reordered, non-finite and truncated streams', () => {
  const decoder = new Decoder(); decoder.accept(meta);
  assert.throws(() => decoder.accept(frame(2)), /reordered/);
  assert.throws(() => decoder.accept({ ...frame(), samples: 1, pcm: Buffer.from(new Float32Array([NaN]).buffer).toString('base64') }), /samples/);
  decoder.accept(frame()); assert.throws(() => decoder.accept({ ...done, samples: 1 }), /Incomplete/);
  decoder.accept(done); assert.throws(() => decoder.accept(frame(2)), /completion/);
});
test('playback starts before synthesis completes and preserves rate and echo reference', async () => {
  const context = new Context(), source = stream(), controller = new AbortController(), reference = {}, receipts = [];
  const playing = new Player(context, { destinations: [context.destination, { node: reference, input: 1 }], onReceipt: value => receipts.push(value) })
    .play(source.response, controller.signal, { rate: .8 });
  source.send(meta); source.send(frame()); await tick();
  assert.equal(context.nodes.length, 1, 'no terminal event or closed HTTP body needed to schedule the first sound');
  assert.equal(context.nodes[0].playbackRate.value, .8);
  assert.deepEqual(context.nodes[0].connections[1], [reference, 0, 1]);
  assert.equal(receipts[0].voice, 'nestor-a');
  source.send(done); source.close(); context.nodes[0].onended();
  const metrics = await playing; assert.equal(metrics.buffer_gaps, 0);
});
test('saved counting speech schedules all ten synthetic PCM markers before closing', async t => {
  let context;
  const markers = [];
  class ReplayContext extends Context {
    constructor() { super(); context = this; }
    createBuffer(...args) {
      const buffer = super.createBuffer(...args);
      buffer.copyToChannel = samples => markers.push(samples[0]);
      return buffer;
    }
  }
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = ReplayContext;
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const phrase = 'Un... deux... trois... quatre... cinq... six... sept... huit... neuf... dix.';
  const source = stream(), speech = new Speech({ retryUnplayed: true });
  const playing = speech.speak(async (_signal, text) => {
    assert.equal(text, phrase);
    return source.response;
  }, { segments: [phrase] });
  source.send({ ...meta, sample_rate: 8000 });
  // Half a second per marker exercises the three-second backpressure limit.
  const samples = 4000;
  for (let sequence = 1; sequence <= 10; sequence++) {
    const pcm = new Float32Array(samples).fill(sequence / 16);
    source.send({ type: 'audio', sequence, samples, pcm: Buffer.from(pcm.buffer).toString('base64') });
  }
  source.send({ type: 'done', frames: 10, samples: 10 * samples });
  source.close();
  for (let i = 0; i < 10; i++) {
    await tick();
    assert.equal(context.state, 'running');
    const node = context.nodes[i];
    assert.ok(node && !node.stopped);
    context.currentTime = node.at + node.buffer.duration;
    node.onended();
  }
  await playing;
  assert.equal(context.state, 'closed');
  assert.deepEqual(markers, Array.from({ length: 10 }, (_, i) => (i + 1) / 16));
});
test('cancellation aborts an unfinished reader and stops scheduled sound', async () => {
  const context = new Context(), source = stream(), controller = new AbortController();
  const playing = new Player(context).play(source.response, controller.signal);
  const rejected = assert.rejects(playing, { name: 'AbortError' });
  source.send(meta); source.send(frame()); await tick(); controller.abort(); await rejected;
  assert.equal(source.cancelled(), true); assert.equal(context.nodes[0].stopped, true);
});
test('a missing terminal receipt fails and clears already scheduled sound', async () => {
  const context = new Context(), source = stream();
  const rejected = assert.rejects(new Player(context).play(source.response, new AbortController().signal), /before completion/);
  source.send(meta); source.send(frame()); source.close(); await rejected;
  assert.equal(context.nodes[0].stopped, true);
});
test('replacement suppresses a late fetch even when its transport ignored cancellation', async t => {
  const contexts = [], previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context { constructor() { super(); contexts.push(this); } };
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const speech = new Speech(); let resolveOld;
  const old = speech.speak(() => new Promise(resolve => { resolveOld = resolve; }));
  const rejected = assert.rejects(old, { name: 'AbortError' }); await tick();
  const source = stream(), current = speech.speak(async () => source.response);
  source.send(meta); source.send(frame()); source.send(done); source.close(); await tick();
  resolveOld(source.response); await rejected;
  assert.equal(contexts[0].nodes.length, 0); assert.equal(contexts[0].state, 'closed');
  contexts[1].nodes[0].onended(); await current; assert.equal(contexts[1].state, 'closed');
});

test('speech scheduling receipt includes time spent awaiting the HTTP response', async t => {
  let context, now = 100, release;
  t.mock.method(performance, 'now', () => now);
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context { constructor() { super(); context = this; } };
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const source = stream();
  const speaking = new Speech().speak(() => new Promise(resolve => { release = resolve; }));
  await tick(); now = 850; release(source.response);
  source.send(meta); source.send(frame()); source.send(done); source.close(); await tick();
  context.nodes[0].onended(); const metrics = await speaking;
  assert.equal(metrics.first_scheduled_ms, 750);
});

test('scheduled playback fires once after the first successful node start and before completion', async () => {
  const context = new Context(), source = stream(); let scheduled = 0;
  const playing = new Player(context, { onScheduled() { scheduled++; assert.equal(context.nodes[0].at > 0, true); } })
    .play(source.response, new AbortController().signal);
  source.send(meta); source.send(frame(1)); await tick();
  assert.equal(scheduled, 1);
  source.send(frame(2)); await tick(); assert.equal(scheduled, 1);
  source.send({ type: 'done', frames: 2, samples: 4800 }); source.close();
  context.nodes.forEach(node => node.onended()); await playing;
});

test('silent padding schedules a frame without claiming a non-silent signal', async () => {
  const context = new Context(), source = stream(); let frames = 0, signals = 0;
  const playing = new Player(context, { onScheduled() { frames++; }, onSignalScheduled() { signals++; } })
    .play(source.response, new AbortController().signal);
  source.send(meta);
  source.send({ ...frame(), pcm: Buffer.from(new Float32Array(2400).buffer).toString('base64') });
  await tick();
  assert.equal(frames, 1);
  assert.equal(signals, 0);
  source.send(frame(2)); await tick();
  assert.equal(signals, 1);
  source.send(frame(3)); await tick(); assert.equal(signals, 1);
  source.send({ type: 'done', frames: 3, samples: 7200 }); source.close();
  context.nodes.forEach(node => node.onended());
  const metrics = await playing;
  assert.ok(Number.isFinite(metrics.first_signal_scheduled_ms));
  assert.match(metrics.basis, /not acoustic/);
});

test('a silent completed stream leaves the signal scheduling time absent', async () => {
  const context = new Context(), source = stream(); let signals = 0;
  const playing = new Player(context, { onSignalScheduled() { signals++; } })
    .play(source.response, new AbortController().signal);
  source.send(meta);
  source.send({ ...frame(), pcm: Buffer.from(new Float32Array(2400).buffer).toString('base64') });
  source.send(done); source.close(); await tick();
  context.nodes.forEach(node => node.onended());
  const metrics = await playing;
  assert.equal(signals, 0);
  assert.equal(metrics.first_signal_scheduled_ms, undefined);
});


test('a segmented reading completes each segment before requesting the next and Stop cancels the remainder', async t => {
  const contexts = [], previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context { constructor() { super(); contexts.push(this); } };
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const requested = [];
  const audio = () => new Response([meta, frame(), done].map(event => JSON.stringify(event)).join('\n'),
    { headers: { 'Content-Type': 'application/x-ndjson' } });
  const speech = new Speech();
  const reading = speech.speak(async (_signal, text) => { requested.push(text); return audio(); }, { segments: ['first', 'second'] });
  await tick();
  assert.deepEqual(requested, ['first']);
  contexts[0].nodes[0].onended(); await tick();
  assert.deepEqual(requested, ['first', 'second']);
  contexts[0].nodes[1].onended(); await reading;
  assert.equal(contexts[0].state, 'closed');
  requested.length = 0;
  const stopped = speech.speak(async (_signal, text) => { requested.push(text); return audio(); }, { segments: ['first', 'never'] });
  const rejected = assert.rejects(stopped, { name: 'AbortError' });
  await tick(); speech.cancel(); await rejected;
  assert.deepEqual(requested, ['first']);
  assert.equal(contexts[1].state, 'closed');
});

test('a failed stream with scheduled audio is terminal and never requests a backup', async t => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context {};
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const requests = [];
  const speech = new Speech({ retryUnplayed: true });
  const response = () => new Response([meta, frame()].map(event => JSON.stringify(event)).join('\n'),
    { headers: { 'Content-Type': 'application/x-ndjson' } });
  await assert.rejects(speech.speak(async (_signal, segment, after) => {
    requests.push({ segment, after }); return response();
  }, { segments: ['first', 'never'] }), error => error.playbackStarted === true);
  assert.deepEqual(requests, [{ segment: 'first', after: null }]);
});

test('an unplayed stream may use one backup and the remaining segments retain that rung', async t => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context {};
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  const refused = new Response('', { headers: { 'Content-Type': 'application/x-ndjson' } });
  const requests = [], spoken = [];
  const speech = new Speech({ retryUnplayed: true, playBrowser: async value => { spoken.push(value.text); } });
  await speech.speak(async (_signal, segment, after) => {
    requests.push({ segment, after });
    return after ? { browserSpeech: { text: segment, language: 'en' } } : refused;
  }, { segments: ['first', 'last'] });
  assert.deepEqual(requests.map(x => x.segment), ['first', 'first', 'last']);
  assert.equal(requests[1].after, refused); assert.equal(requests[2].after, refused);
  assert.deepEqual(spoken, ['first', 'last']);
});

test('Stop during browser fallback prevents every remaining reading segment', async t => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = class extends Context {};
  t.after(() => { if (previous) globalThis.AudioContext = previous; else delete globalThis.AudioContext; });
  let speech, started;
  const ready = new Promise(resolve => { started = resolve; });
  const requests = [];
  speech = new Speech({ playBrowser: async (_value, signal) => {
    started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  const reading = speech.speak(async (_signal, text) => {
    requests.push(text); return { browserSpeech: { text, language: 'en' } };
  }, { segments: ['first', 'never'] });
  const stopped = assert.rejects(reading, { name: 'AbortError' });
  await ready; speech.cancel(); await stopped;
  assert.deepEqual(requests, ['first']);
});

test('first output estimate includes queued silence, in-frame silence, speed and reported output latency', async t => {
  let now = 100; t.mock.method(performance, 'now', () => now);
  const context = new Context(); context.baseLatency = .01; context.outputLatency = .02;
  const source = stream(), observed = [], bytes = [];
  const playing = new Player(context, { onFirstBytes: () => bytes.push(now), onSignalScheduled: value => observed.push(value) })
    .play(source.response, new AbortController().signal, { rate: .8 });
  now = 200; source.send(meta);
  const silence = { ...frame(), pcm: Buffer.from(new Float32Array(2400).buffer).toString('base64') };
  source.send(silence); await tick(); assert.equal(observed.length, 0);
  const samples = new Float32Array(2400); samples.fill(.2, 1200);
  now = 220; source.send({ ...frame(2), pcm: Buffer.from(samples.buffer).toString('base64') }); await tick();
  // 40 ms startup + 125 ms preceding silence + 62.5 ms in-frame silence + 30 ms output.
  assert.equal(observed[0].queueMs, 227.5); assert.equal(observed[0].outputLatencyMs, 30);
  assert.equal(observed[0].aheadMs, 257.5); assert.deepEqual(bytes, [200]);
  source.send({ type: 'done', frames: 2, samples: 4800 }); source.close();
  context.nodes.forEach(node => node.onended()); const metrics = await playing;
  assert.equal(metrics.first_signal_output_ms, 378); assert.equal(metrics.first_bytes_ms, 100);
});

test('a midstream buffer gap is observed even when Stop cancels the clause', async () => {
  const context = new Context(), source = stream(), controller = new AbortController(), gaps = [];
  const playing = new Player(context, { onGap: ms => gaps.push(ms) }).play(source.response, controller.signal);
  const rejected = assert.rejects(playing, { name: 'AbortError' });
  source.send(meta); source.send(frame()); await tick();
  context.currentTime = 0.5;
  source.send(frame(2)); await tick();
  controller.abort(); await rejected;
  assert.deepEqual(gaps, [360]);
});
