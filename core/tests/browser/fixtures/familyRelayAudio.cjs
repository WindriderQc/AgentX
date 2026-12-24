'use strict';

// Exercise real Core continuity with two synthetic resident/inference boundaries.
const { createConversationContinuity } = require('../../../src/services/routing/conversationContinuity');
const { inferenceConflict } = require('../../../src/services/runtimeInferenceConflict');
const primary = 'http://127.0.0.1:11434', guardian = 'http://127.0.0.2:11434';
let resident = true;
function options() {
  return { conversationEnv: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' },
    continuityExecute: createConversationContinuity({
      readPolicy: () => JSON.stringify({ hosts: ['guardian'] }),
      readSnapshot: async () => ({ hosts: { primary, guardian }, tasks: {
        voice_persona_chat: { model: 'fixture-primary', hostUrl: primary, pinAligned: true, contextSize: 32768 } } }),
      deps: { hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: 'fixture-guardian', contextSize: 8192 }] }) },
        assertHostAvailableForConsumer: async () => {}, modelsMatch: (a, b) => a === b,
        fetch: async () => Response.json({ models: resident ? [{ name: 'fixture-guardian', context_length: 8192 }] : [] }) },
      execute: async body => {
        if (body.model === 'fixture-primary') {
          const now = new Date();
          const failure = inferenceConflict({ inferences: [{ state: 'ACTIVE', mode: 'shared', host: primary, model: body.model,
            acquiredAt: now, expiresAt: new Date(+now + 60000) }] }, { mode: 'exclusive', host: primary, resourceIds: [] }, now);
          throw Object.assign(Error('Synthetic pre-dispatch refusal'), { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure });
        }
        if (!resident || body.model !== 'fixture-guardian') throw Error('Unexpected fixture dispatch');
        return { ok: true, body: { message: { content: 'Les cristaux forment des flocons.' } }, metadata: { model: body.model } };
      }
    }) };
}
function install(app) {
  app.post('/fixture/guardian-residency', (req, res) => { resident = req.body.available === true; res.sendStatus(204); });
}

// Runs inside Chromium on the mounted Family page. Gate only delivery of the real
// handler's synthetic frames, so the recognizer can finish at an exact boundary.
async function journey() {
  const check = (value, message) => { if (!value) throw Error(message); };
  const c = window.fixtureConversation, originalFetch = window.fetch.bind(window);
  const question = 'Hey Nestor, explique les flocons.', final = 'Les cristaux forment des flocons.';
  const until = async predicate => {
    const end = performance.now() + 6000;
    while (!predicate()) { if (performance.now() > end) throw Error('Timed out: ' + c.state); await new Promise(r => setTimeout(r, 5)); }
  };
  const outcomes = [];
  for (const scenario of ['noise', 'echo', 'new-question', 'partial-notice', 'guardian-unavailable']) {
    const available = scenario !== 'guardian-unavailable';
    await originalFetch('/fixture/guardian-residency', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ available }) });
    const played = [], receipts = [], timings = [];
    let release, requests = 0, interruptions = 0;
    c.io.synthesize = async value => value.text;
    c.audio.play = async (text, _signal, _flag, _gain, callbacks = {}) => {
      played.push(text);
      if (scenario === 'partial-notice' && played.length === 1) throw Object.assign(Error('Synthetic interruption of waiting audio'), { playbackStarted: true });
      callbacks.onScheduled?.(); callbacks.onSignalScheduled?.({ aheadMs: 0, outputLatencyMs: 0, queueMs: 0 });
    };
    window.fetch = async (url, init) => {
      const path = new URL(url, location.href).pathname;
      if (path.endsWith('/voice-timings')) timings.push(JSON.parse(init.body));
      if (path.endsWith('/interrupt')) interruptions++;
      if (!path.endsWith('/turns/text')) return originalFetch(url, init);
      const first = ++requests === 1;
      const response = await originalFetch(url, init), frames = await response.text();
      const done = frames.trim().split('\n').map(JSON.parse).find(row => row.type === 'done');
      check(done, 'Terminal frame missing'); receipts.push(done.data);
      if (!first) return new Response(frames, { headers: response.headers });
      return new Response(new ReadableStream({ start(controller) {
        const bytes = s => new TextEncoder().encode(s);
        // A waiting notice is independently spoken by the real NDJSON consumer.
        if (scenario !== 'new-question') controller.enqueue(bytes(JSON.stringify({ type: 'status', phase: 'waiting_host' }) + '\n'));
        release = () => { if (!init.signal.aborted) { controller.enqueue(bytes(frames)); controller.close(); } };
        init.signal.addEventListener('abort', () => controller.error(new DOMException('Interrupted', 'AbortError')), { once: true });
      } }), { headers: response.headers });
    };
    const firstTurn = say(question);
    await until(() => release && (scenario === 'new-question' || played.length > 0));
    const evidence = receipts[0].tools.conversationRelay || receipts[0].tools.conversationContinuity;
    check(evidence.primaryRefusal.cause === 'inference_active', 'Missing primary refusal receipt');
    check(available ? evidence.completed && evidence.model === 'fixture-guardian' : evidence.state === 'status_only', 'Unexpected guardian result');
    if (scenario === 'noise' || scenario === 'echo') await say(scenario === 'noise' ? '' : played[0]);
    if (scenario === 'new-question') await say('Explique aussi les nuages.');
    release(); await firstTurn;
    await until(() => timings.some(row => row.timings.playbackOutcome));
    if (scenario === 'new-question') {
      check(requests === 2 && interruptions === 1, 'A new question must replace exactly one turn');
      check(timings.some(row => row.timings.stopReason === 'barge_in' && row.timings.firstSignalScheduled == null), 'Expected interruption before first scheduled signal');
    } else {
      check(requests === 1 && interruptions === 0, 'Spurious turn or interruption');
      check(played[0].includes('occupé'), 'Expected separate waiting notice');
    }
    const spoken = played.join(' ');
    const expected = available ? final : 'Big Brain traite une autre demande. Réessaie dans un instant.';
    check(spoken.split(expected).length === 2, 'Expected one useful answer or truthful unavailable status');
    check(c.state === 'listening', 'Listening must recover');
    outcomes.push({ scenario, requests, interruptions, guardian: available ? 'completed' : 'status_only' });
  }
  return { ok: true, outcomes, realDevicePermissions: 0, liveModelCalls: 0 };
}
module.exports = { options, install, journey };
