'use strict';

const { READ_MIN_CHARS, READ_SAMPLES, RELOAD_LOAD_MS, createPromptCacheTracker } = require('../../src/services/routing/promptCacheAttribution');
const { restorePromptCacheReads } = require('../../src/services/routing/promptCacheReadHistory');

const TARGET = 'http://gpu-a:11434\nqwen35:27b';
const NOW = Date.parse('2026-01-15T12:00:00Z');

// The inference log as the restore reads it: newest rows first.
function log(rows, { fail = false } = {}) {
  const calls = [];
  const InferenceLog = {
    find(filter) {
      const query = { filter };
      calls.push(query);
      const chain = {
        sort(order) { query.sort = order; return chain; },
        limit(count) { query.limit = count; return chain; },
        select(fields) { query.select = fields; return chain; },
        maxTimeMS(value) { query.maxTimeMS = value; return chain; },
        lean: async () => { if (fail) throw new Error('log unavailable'); return rows; },
      };
      return chain;
    },
  };
  return { InferenceLog, calls };
}
const row = (promptEvalMs, chars) => ({ promptEvalMs, promptCache: { chars } });

describe('prompt cache reading speed after a restart', () => {
  test('the first record for a target takes back its earlier whole-prompt reads, once', async () => {
    const tracker = createPromptCacheTracker();
    const { InferenceLog, calls } = log([row(2_200, 20_000), row(250, 20_000), row(2_000, 20_000), row(1_800, 20_000)]);
    const restore = () => restorePromptCacheReads({ target: TARGET }, { InferenceLog, tracker, now: () => NOW });
    await Promise.all([restore(), restore()]);
    await restore();
    expect(calls).toHaveLength(1);
    expect(calls[0].filter).toMatchObject({
      host: 'http://gpu-a:11434',
      model: 'qwen35:27b',
      'promptCache.verdict': 'cold',
      'promptCache.chars': { $gte: READ_MIN_CHARS },
      promptEvalMs: { $gt: 0 },
      loadMs: { $not: { $gte: RELOAD_LOAD_MS } },
    });
    expect(NOW - calls[0].filter.timestamp.$gte.getTime()).toBe(14 * 24 * 60 * 60 * 1000);
    expect(calls[0]).toMatchObject({ sort: { timestamp: -1 }, limit: READ_SAMPLES });
    expect(calls[0].maxTimeMS).toBeGreaterThan(0);
    // Three whole reads agree; the cache hit recorded as cold among them is left out.
    expect(tracker.readsRestored(TARGET)).toBe(true);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(0.1);
  });

  test('a log that cannot be read leaves the speed to be learned again, without failing the record', async () => {
    const tracker = createPromptCacheTracker();
    const { InferenceLog, calls } = log([], { fail: true });
    await expect(restorePromptCacheReads({ target: TARGET }, { InferenceLog, tracker })).resolves.toBeUndefined();
    await restorePromptCacheReads({ target: TARGET }, { InferenceLog, tracker });
    expect(calls).toHaveLength(1);
    expect(tracker.readsRestored(TARGET)).toBe(true);
    expect(tracker.readMsPerChar(TARGET)).toBeNull();
  });

  test('a call that was not observed asks nothing', async () => {
    const { InferenceLog, calls } = log([]);
    await restorePromptCacheReads(null, { InferenceLog });
    await restorePromptCacheReads({ target: 'no-model' }, { InferenceLog });
    expect(calls).toHaveLength(0);
  });
});
