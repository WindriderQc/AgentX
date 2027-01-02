'use strict';

// Research harness only. A synthetic typed turn may establish an earlier
// checkpoint than a long task. Its cost and success are separate from voice.
// Never connect this to a household session or to a scheduled warm-up.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

async function prepareTrial({ claimOnce, checkAdmission, native, journal }) {
  // The operator supplies a durable single-use identity and existing native
  // transport. No automatic retry, even if the receipt is missing.
  assert.equal(await checkAdmission(), true, 'An admitted operator trial is required');
  const { sessionId, turnId } = await claimOnce();
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  assert(sessionId.startsWith('pilot-') && uuid.test(sessionId.slice(6)));
  assert(uuid.test(turnId));
  const start = performance.now();
  let done = false, metrics;
  await native({
    sessionId, turnId, channel: 'text',
    text: 'Exemple fictif sans outils. Quel est le contraire de petit ? Réponds seulement « grand », sans carte.'
  }, event => {
    if (event.journal) {
      const { runId, key, state } = event.journal;
      return journal({ runId, key, state });
    }
    if (event.metric) metrics = event.metric;
    if (event.type === 'error') throw new Error('Synthetic preparation failed');
    if (event.type === 'done') {
      assert(!done && event.evidence?.authority === 'hermes' && event.evidence.status === 'observed');
      assert.equal(event.evidence.receipts?.length, 0);
      assert.equal(event.data?.written?.status, 'complete');
      assert.equal(event.data?.display?.length, 0);
      assert(/^grand[.!]?$/iu.test(event.data.reply.text.trim()), 'Unexpected synthetic answer');
      done = true;
    }
  });
  assert(done && metrics?.samePrefix === true && metrics.tools === 0 && !metrics.code);
  const { input_tokens: tokensIn, output_tokens: tokensOut } = metrics.usage || {};
  assert([tokensIn, tokensOut, metrics.at].every(v => Number.isSafeInteger(v) && v > 0));
  return { elapsedMs: Math.round(performance.now() - start), tokensIn, tokensOut, terminalAt: metrics.at };
}

// Same-host correlation is performed by the operator before sharing the
// counters. Missing or contradictory data must never count as a cache hit.
function classifyReturn({ common, discarded, restored, forced }) {
  if (!Number.isSafeInteger(common) || common < 1) return 'unknown';
  if (forced === false && Number.isSafeInteger(restored) && restored > 0 && restored <= common) {
    return 'restored';
  }
  if (forced !== true || restored !== null) return 'unknown';
  if (Array.isArray(discarded) && discarded.length
      && discarded.every(n => Number.isSafeInteger(n) && n > common)) return 'checkpoint_too_late';
  return 'full_read';
}

module.exports = { prepareTrial, classifyReturn };
