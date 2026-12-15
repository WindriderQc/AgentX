'use strict';

/**
 * A model's reading speed, taken back from the inference log after a restart.
 *
 * Core judges whether a prompt was read again against the speed it learned
 * from earlier calls (promptCacheAttribution). A restart empties that memory,
 * and the calls that follow teach it badly: the model still holds the prompts
 * of before, so the first calls Core takes for whole reads are often cache
 * hits. The log already has, for each host and model, the calls that had
 * nothing to reuse; the first call recorded for a target reads them back, once.
 */

const { READ_MIN_CHARS, READ_SAMPLES, RELOAD_LOAD_MS, promptCacheReads } = require('./promptCacheAttribution');

const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const QUERY_MS = 2000;
const pending = new Map();

async function readRates(InferenceLog, target, now) {
  const [host, model] = target.split('\n');
  const rows = await InferenceLog.find({
    host,
    model,
    timestamp: { $gte: new Date(now() - WINDOW_MS) },
    'promptCache.verdict': 'cold',
    'promptCache.chars': { $gte: READ_MIN_CHARS },
    promptEvalMs: { $gt: 0 },
    loadMs: { $not: { $gte: RELOAD_LOAD_MS } },
  }).sort({ timestamp: -1 }).limit(READ_SAMPLES).select({ _id: 0, promptEvalMs: 1, 'promptCache.chars': 1 })
    .maxTimeMS(QUERY_MS).lean();
  return rows.reverse().map(row => row.promptEvalMs / row.promptCache.chars);
}

/**
 * Before a call's verdict: give its target the samples of before the restart.
 * A log that cannot be read leaves the speed to be learned again.
 */
async function restorePromptCacheReads(observation, { InferenceLog, tracker = promptCacheReads, now = Date.now } = {}) {
  const target = observation?.target;
  if (typeof target !== 'string' || !target.includes('\n') || tracker.readsRestored(target)) return;
  if (!pending.has(target)) {
    pending.set(target, readRates(InferenceLog, target, now).catch(() => [])
      .then(rates => tracker.restoreReads(target, rates))
      .finally(() => pending.delete(target)));
  }
  await pending.get(target);
}

module.exports = { restorePromptCacheReads };
