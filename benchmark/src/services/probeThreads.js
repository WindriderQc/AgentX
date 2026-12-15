'use strict';

/**
 * Runner defaults for Benchmark requests to a pinned model: reuse the CPU
 * thread count and speculative draft length unless the experiment sets them.
 *
 * On a CPU-resident host the pin of a model carries its thread count (Core's
 * host registry publishes it). A probe without it lets Ollama start its
 * default thread count: the model reloads, and on a service capped below the
 * machine's cores it is measured several times slower than it serves.
 */

const hostConfig = require('../helpers/ollamaHostConfig');

function withPinThreads(hostUrl, body) {
  if (!body || typeof body !== 'object' || !body.model) return body;
  // An unload request carries no generation options.
  if (body.keep_alive === 0 || body.keep_alive === '0') return body;
  const defaults = {};
  if (body.options?.num_thread == null) {
    const threads = hostConfig.getHostPinThreads?.(hostUrl, body.model);
    if (threads) defaults.num_thread = threads;
  }
  if (body.options?.draft_num_predict == null) {
    const draft = hostConfig.getHostPinDraftNumPredict?.(hostUrl, body.model);
    if (draft != null) defaults.draft_num_predict = draft;
  }
  return Object.keys(defaults).length ? { ...body, options: { ...body.options, ...defaults } } : body;
}

module.exports = { withPinThreads };
