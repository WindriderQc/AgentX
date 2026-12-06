'use strict';

/**
 * Voice responsiveness probe of the Full profile.
 *
 * A spoken conversation needs the first word back within about a second, and
 * an assistant turn carries a large standing prompt (instructions, tool
 * definitions, memory). This probe finds the largest prompt a model can carry
 * while still answering that fast.
 *
 * For each prompt size it runs pairs of turns on one window:
 * - a cold turn: a prompt with a unique first line, evaluated in full;
 * - a warm turn: the same prompt plus a short new question, so Ollama's prompt
 *   cache serves the shared prefix and only the new question is evaluated.
 * The warm turn is what a running conversation feels like; the cold turn is the
 * first turn after the standing prompt changed.
 *
 * Times come from Ollama's own phases, like the agent-sized prefill series:
 * time to first token is the prompt evaluation plus one generated token. With
 * a cache hit prompt_eval_count still reports every token, so a cache hit is
 * read from the evaluation time instead.
 */

const { generate, listRunning } = require('../../clients/ollamaClient');
const { generateFillPrompt, isolatePrompt } = require('../contextProbePayload');

const DEFAULT_VOICE_PROMPT_TOKENS = Object.freeze([4096, 8192, 16384, 24576]);
const DECODE_TOKENS = 64;
const DEFAULT_REPEATS = 2;
const CTX_MARGIN = 512;
const MIN_PROMPT_COVERAGE_RATIO = 0.8;
// A warm turn that evaluates in under half the cold time reused the cache.
const CACHE_HIT_RATIO = 0.5;
// Fluent spoken conversation: first word within a second, and generation
// faster than speech so text-to-speech never waits for text.
const VOICE_THRESHOLDS = Object.freeze({ warmTtftMs: 1000, decodeTokensPerSec: 15 });

const normalizeModelName = value => String(value || '').trim().replace(/:latest$/i, '').toLowerCase();
const ms = ns => (Number(ns) > 0 ? Number((Number(ns) / 1e6).toFixed(1)) : null);

function parseTokens(raw, fallback = DEFAULT_VOICE_PROMPT_TOKENS) {
  if (raw == null || raw === '') return [...fallback];
  const values = String(raw).split(',').map(part => Number.parseInt(part.trim(), 10))
    .filter(value => Number.isInteger(value) && value > 0);
  return values.length ? [...new Set(values)].sort((a, b) => a - b) : [...fallback];
}

function median(values) {
  const finite = values.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!finite.length) return null;
  const middle = Math.floor(finite.length / 2);
  return finite.length % 2 ? finite[middle] : Number(((finite[middle - 1] + finite[middle]) / 2).toFixed(1));
}

/** One window for every size, so Ollama does not reload between turns. */
function planWindow(sizes, { safeNumCtx, pinnedNumCtx }) {
  const safe = Number(safeNumCtx) > 0 ? Math.floor(Number(safeNumCtx)) : null;
  if (safe == null) return { numCtx: null, fits: () => false, reason: 'No verified safe context' };
  const need = tokens => tokens + DECODE_TOKENS * 2 + CTX_MARGIN;
  const fitting = sizes.filter(tokens => need(tokens) <= safe);
  if (!fitting.length) return { numCtx: null, fits: () => false, reason: `Smallest size needs more than safe ${safe}` };
  const largest = need(Math.max(...fitting));
  const pinned = Number(pinnedNumCtx) > 0 ? Math.floor(Number(pinnedNumCtx)) : null;
  // The pinned window is the one the assistant actually runs at; use it when
  // it holds the largest fitting size, otherwise the smallest 1k step that does.
  const numCtx = pinned && pinned >= largest && pinned <= safe ? pinned : Math.min(safe, Math.ceil(largest / 1024) * 1024);
  return { numCtx, fits: tokens => need(tokens) <= numCtx, reason: `Requires more than ${numCtx} ctx` };
}

async function runTurn(hostUrl, modelName, prompt, { numCtx, timeoutMs, signal }) {
  const startedAt = Date.now();
  const data = await generate(hostUrl, {
    model: modelName,
    prompt,
    stream: false,
    think: false,
    options: { num_ctx: numCtx, num_predict: DECODE_TOKENS, temperature: 0, seed: 7 },
  }, { timeoutMs, signal });
  const promptEvalMs = ms(data?.prompt_eval_duration);
  const evalCount = Number(data?.eval_count) || 0;
  const evalMs = ms(data?.eval_duration);
  const firstTokenMs = evalCount > 0 && evalMs ? evalMs / evalCount : null;
  return {
    promptTokens: Number(data?.prompt_eval_count) || 0,
    promptEvalDurationMs: promptEvalMs,
    ttftMs: promptEvalMs > 0 && firstTokenMs != null ? Number((promptEvalMs + firstTokenMs).toFixed(1)) : null,
    decodeTokensPerSec: evalCount > 1 && evalMs ? Number((evalCount / (evalMs / 1000)).toFixed(2)) : null,
    completionTokens: evalCount,
    latencyMs: Date.now() - startedAt,
  };
}

async function runPair(hostUrl, modelName, { promptTokens, numCtx, fillScale, timeoutMs, signal }) {
  const { prompt: filler } = generateFillPrompt(Math.round(promptTokens * fillScale), { decodeIntegers: DECODE_TOKENS });
  const prefix = isolatePrompt(filler);
  try {
    const cold = await runTurn(hostUrl, modelName, prefix, { numCtx, timeoutMs, signal });
    const followUp = `${prefix}\n\nNew question: output the integers ${DECODE_TOKENS} down to 1 separated by spaces.`;
    const warm = await runTurn(hostUrl, modelName, followUp, { numCtx, timeoutMs, signal });
    const running = await listRunning(hostUrl, { timeoutMs: Math.min(timeoutMs, 30_000), signal });
    const resident = (running?.models || []).find(entry =>
      normalizeModelName(entry?.name || entry?.model) === normalizeModelName(modelName));
    const runtimeContextLength = Number(resident?.context_length ?? resident?.contextLength);
    const coverage = cold.promptTokens / promptTokens;
    const cacheHit = cold.promptEvalDurationMs > 0 && warm.promptEvalDurationMs > 0
      && warm.promptEvalDurationMs < cold.promptEvalDurationMs * CACHE_HIT_RATIO;
    const status = Number.isFinite(runtimeContextLength) && runtimeContextLength !== numCtx ? 'context_mismatch'
      : coverage < MIN_PROMPT_COVERAGE_RATIO ? 'prompt_underfill'
        : !(cold.ttftMs > 0 && warm.ttftMs > 0) ? 'invalid_timing' : 'pass';
    return {
      status,
      promptTokens: cold.promptTokens,
      promptCoveragePct: Number((coverage * 100).toFixed(1)),
      coldTtftMs: cold.ttftMs,
      warmTtftMs: warm.ttftMs,
      cacheHit,
      decodeTokensPerSec: median([cold.decodeTokensPerSec, warm.decodeTokensPerSec]),
      runtimeContextLength: Number.isInteger(runtimeContextLength) ? runtimeContextLength : null,
      fillScale: Number(fillScale.toFixed(4)),
      error: status === 'context_mismatch' ? `Ollama ran the request at ${runtimeContextLength} context, not ${numCtx}`
        : status === 'prompt_underfill' ? `Prompt evaluation ${cold.promptTokens}/${promptTokens} tokens` : null,
    };
  } catch (error) {
    if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : error);
    return { status: 'error', fillScale, error: error.message };
  }
}

function sizeVerdict(size, thresholds = VOICE_THRESHOLDS) {
  if (size.status !== 'pass') return null;
  return size.warmTtftMs != null && size.warmTtftMs <= thresholds.warmTtftMs
    && size.decodeTokensPerSec != null && size.decodeTokensPerSec >= thresholds.decodeTokensPerSec;
}

/**
 * Summary used by the leaderboard: the largest prompt size, counted from the
 * smallest, at which every measured size so far stays fluent.
 */
function summarizeVoice(sizes, thresholds = VOICE_THRESHOLDS) {
  const measured = (sizes || []).filter(size => size.status === 'pass');
  if (!measured.length) return { status: 'not_measured', fluentPromptTokens: null, thresholds };
  let fluent = null;
  for (const size of [...measured].sort((a, b) => a.promptTokens - b.promptTokens)) {
    if (!sizeVerdict(size, thresholds)) break;
    fluent = size;
  }
  return {
    status: fluent ? 'fluent' : 'too_slow',
    fluentPromptTokens: fluent ? fluent.targetPromptTokens : null,
    warmTtftMs: fluent ? fluent.warmTtftMs : measured[0].warmTtftMs,
    coldTtftMs: fluent ? fluent.coldTtftMs : measured[0].coldTtftMs,
    decodeTokensPerSec: fluent ? fluent.decodeTokensPerSec : measured[0].decodeTokensPerSec,
    largestMeasuredPromptTokens: Math.max(...measured.map(size => size.targetPromptTokens)),
    thresholds,
  };
}

/**
 * @returns {Promise<object>} stored as profile.voiceProbe
 */
async function runVoiceProbe(hostUrl, modelName, {
  safeNumCtx, pinnedNumCtx = null, timeoutMs = 300000, signal, checkpoint = () => {}, onProgress = () => {},
  repeats = DEFAULT_REPEATS, sizes = parseTokens(process.env.PROFILER_VOICE_PROMPT_TOKENS),
} = {}) {
  const window = planWindow(sizes, { safeNumCtx, pinnedNumCtx });
  const results = [];
  let fillScale = 1;
  for (const [index, target] of sizes.entries()) {
    checkpoint();
    if (!window.fits(target)) {
      const skipped = { targetPromptTokens: target, status: 'skipped', samples: [], error: window.reason };
      results.push(skipped);
      onProgress({ index: index + 1, total: sizes.length, size: skipped });
      continue;
    }
    const samples = [];
    let retries = 0;
    while (samples.length < repeats) {
      checkpoint();
      const sample = await runPair(hostUrl, modelName, { promptTokens: target, numCtx: window.numCtx, fillScale, timeoutMs, signal });
      checkpoint();
      if (sample.promptTokens > 0) fillScale = Math.min(2, Math.max(0.5, fillScale * target / sample.promptTokens));
      if (sample.status === 'prompt_underfill' && retries < 2) { retries += 1; continue; }
      samples.push(sample);
      if (sample.status !== 'pass') break;
    }
    const passing = samples.filter(sample => sample.status === 'pass');
    const result = {
      targetPromptTokens: target,
      status: passing.length === repeats ? 'pass' : (samples.find(sample => sample.status !== 'pass')?.status || 'error'),
      promptTokens: median(passing.map(sample => sample.promptTokens)),
      coldTtftMs: median(passing.map(sample => sample.coldTtftMs)),
      warmTtftMs: median(passing.map(sample => sample.warmTtftMs)),
      cacheHit: passing.length > 0 && passing.every(sample => sample.cacheHit),
      decodeTokensPerSec: median(passing.map(sample => sample.decodeTokensPerSec)),
      samples,
      error: passing.length === repeats ? null : (samples.find(sample => sample.status !== 'pass')?.error || null),
    };
    result.fluent = sizeVerdict(result);
    results.push(result);
    onProgress({ index: index + 1, total: sizes.length, size: result });
    if (result.status === 'error') break;
  }
  return {
    numCtx: window.numCtx,
    decodeTokens: DECODE_TOKENS,
    repeats,
    sizes: results,
    summary: summarizeVoice(results),
    measuredAt: new Date().toISOString(),
  };
}

module.exports = {
  DEFAULT_VOICE_PROMPT_TOKENS,
  VOICE_THRESHOLDS,
  runVoiceProbe,
  summarizeVoice,
  _internal: { parseTokens, planWindow, sizeVerdict, median },
};
