'use strict';
const { fullPhaseRepeatCount } = require('./profilerQualification');

const hostTestService = require('../hostTestService');
const { jsonMutationDuration } = require('./profilerMutationObservation');
const { listRunning, generate } = require('../../clients/ollamaClient');
const { isSameOllamaModel } = require('../../helpers/ollamaModelIdentity');
const logger = require('../../../config/logger');
const { _median, summarizePositiveMeasurements } = require('./profilerStatistics');
const { _formatCtx } = require('./profilerContextInsight');

/**
 * Detect GPU spill by querying Ollama /api/ps and comparing size_vram vs size.
 * If size_vram < size, the model has spilled weights to CPU RAM.
 */
async function _detectSpill(hostUrl, modelName, signal = null) {
  const safeDefaults = {
    spillDetected: null,
    verified: false,
    lastSafeNumCtx: null,
    spillNumCtx: null,
    vramAtSpill: null,
    sizeVram: null,
    sizeTotal: null
  };

  try {
    const data = await listRunning(hostUrl, { timeoutMs: 8000, signal });
    const models = data.models || [];

    // Same matcher as contextProbeService.snapshotGpuOffload — the two spill
    // checks must agree on which /api/ps row is "this model".
    const entry = models.find(m =>
      isSameOllamaModel(m.name, modelName) || isSameOllamaModel(m.model, modelName)
    );

    if (!entry) {
      logger.debug(`_detectSpill: model ${modelName} not found in /api/ps on ${hostUrl}`);
      return safeDefaults;
    }

    const sizeVram = entry.size_vram;
    const sizeTotal = entry.size;
    if (!Number.isFinite(Number(sizeVram)) || !Number.isFinite(Number(sizeTotal)) || Number(sizeTotal) <= 0) {
      return safeDefaults;
    }
    const spillDetected = require('../probePlacement').placementMismatch(hostUrl, sizeTotal, sizeVram);

    return {
      spillDetected,
      verified: true,
      lastSafeNumCtx: null,
      spillNumCtx: null,
      vramAtSpill: spillDetected ? Math.round(sizeVram / (1024 * 1024)) : null,
      sizeVram,
      sizeTotal
    };
  } catch (err) {
    if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : err);
    logger.debug(`_detectSpill: failed to query ${hostUrl}/api/ps — ${err.message}`);
    return safeDefaults;
  }
}

// A curve request must outlast its own prefill. Above the floor (the host-test
// timeout, which covers load checks, decode and overhead) each fill gets twice
// the prefill time predicted from the slowest prompt-eval rate measured so far:
// the rate drops as the fill grows. The cap stays below the probe's 600 s
// transport policy minus the stop-proof backstop.
const CURVE_TIMEOUT_CAP_MS = 540_000;
const CURVE_PREFILL_MARGIN = 2;

function _curveRequestTimeoutMs(promptTokens, promptEvalRates, floorMs) {
  const floor = Math.min(CURVE_TIMEOUT_CAP_MS, Math.max(1000, Number(floorMs) || 60_000));
  const rates = (promptEvalRates || []).map(Number).filter(rate => Number.isFinite(rate) && rate > 0);
  if (!rates.length || !(promptTokens > 0)) return floor;
  const prefillMs = (promptTokens / Math.min(...rates)) * 1000;
  return Math.min(CURVE_TIMEOUT_CAP_MS, Math.round(floor + CURVE_PREFILL_MARGIN * prefillMs));
}

// The curve describes the window the host serves: when the model is pinned on
// the host below the verified maximum, fills are taken of the pinned
// allocation. The context probe still verifies the maximum for pin proposals.
function _curveContext(maxVerifiedCtx, pinnedCtx) {
  const max = Number(maxVerifiedCtx);
  const pin = Number(pinnedCtx);
  return Number.isSafeInteger(pin) && pin > 0 && (!(max > 0) || pin < max)
    ? { numCtx: pin, source: 'pin' }
    : { numCtx: maxVerifiedCtx, source: 'max_verified' };
}

/**
 * Test throughput at 5 context fill percentages: 10%, 25%, 50%, 75%, 90%.
 * Returns array of { contextFillPct, numCtx, tokensPerSec, vramUsedMiB, gpuOffloaded }.
 * A fill that times out ends the curve: every later fill is larger.
 */
async function _runThroughputCurve(hostUrl, modelName, maxCtx, settings, notify, { checkpoint = () => {}, claimIdentity = null, signal = null } = {}) {
  const percentages = [10, 25, 50, 75, 90];
  const minimumSamples = fullPhaseRepeatCount(settings);
  const floorMs = (Number(settings.testTimeoutSec) || 60) * 1000;
  const promptEvalRates = [];
  const results = [];
  let timedOut = false;

  for (const pct of percentages) {
    if (timedOut) break;
    checkpoint();
    const numCtx = Math.max(512, Math.round(maxCtx));
    if (notify) notify('throughput_curve', { message: `Throughput curve: testing ${pct}% fill (${_formatCtx(numCtx)} ctx)…` });
    // Same prompt size as hostTestConfig.buildProbePlan for a scaled workload.
    const promptTokens = Math.max(100, Math.floor(numCtx * (pct / 100)));
    const samples = [];
    for (let repeat = 1; repeat <= minimumSamples && !timedOut; repeat += 1) {
      try {
        checkpoint();
        const timeoutMs = _curveRequestTimeoutMs(promptTokens, promptEvalRates, floorMs);
        const testResult = await hostTestService.testModelOnHost(modelName, hostUrl, {
          numPredict: settings.numPredict,
          contextFillPct: pct,
          numCtx,
          promptWorkloadMode: 'scaled',
          timeoutMs,
          benchmarkClaim: claimIdentity,
          assertClaimActive: checkpoint,
          signal
        });
        checkpoint();
        const spillCheck = await _detectSpill(hostUrl, modelName, signal);
        checkpoint();
        if (testResult.status === 'pass') promptEvalRates.push(testResult.promptEvalTokensPerSec);
        if (testResult.status === 'timeout') timedOut = true;
        samples.push({
          repeat,
          status: testResult.status === 'pass' ? 'pass' : 'error',
          tokensPerSec: testResult.tokensPerSec,
          promptEvalTokensPerSec: testResult.promptEvalTokensPerSec ?? null,
          timeoutMs,
          vramUsedMiB: testResult.vramUsedMiB,
          gpuOffloaded: spillCheck.verified === true ? spillCheck.spillDetected : null,
          error: testResult.status === 'pass' ? null : (testResult.error || testResult.status)
        });
      } catch (err) {
        if (signal?.aborted || err.retainAdmission === true
          || err.code === 'BENCHMARK_CLAIM_LOST' || err.code === 'BENCHMARK_CLAIM_STOPPED') throw err;
        logger.warn(`_runThroughputCurve: ${pct}% repeat ${repeat} failed for ${modelName} — ${err.message}`);
        samples.push({ repeat, status: 'error', tokensPerSec: null, vramUsedMiB: null, gpuOffloaded: null, error: err.message });
      }
    }
    const passing = samples.filter(sample => sample.status === 'pass'
      && Number(sample.tokensPerSec) > 0);
    const throughputStatistics = summarizePositiveMeasurements(
      passing.map(sample => sample.tokensPerSec),
      { minimumSamples }
    );
    results.push({
      contextFillPct: pct,
      numCtx,
      tokensPerSec: throughputStatistics.p50 || 0,
      vramUsedMiB: _median(passing.map(sample => Number(sample.vramUsedMiB)).filter(Number.isFinite)),
      gpuOffloaded: samples.every(sample => sample.gpuOffloaded === false)
        ? false
        : samples.some(sample => sample.gpuOffloaded === true) ? true : null,
      sampleCount: samples.length,
      passingSampleCount: passing.length,
      minimumSamples,
      samples,
      throughputStatistics
    });
  }

  return results;
}

/**
 * Test generation stability at 3 output token lengths: 64, 256, 512.
 * Returns array of { numPredict, tokensPerSec, totalLatencyMs }.
 */
async function _runGenerationStability(hostUrl, modelName, numCtx, settings, notify, { checkpoint = () => {}, claimIdentity = null, signal = null } = {}) {
  const targets = [64, 256, 512];
  const minimumSamples = fullPhaseRepeatCount(settings);
  const results = [];

  for (const target of targets) {
    checkpoint();
    if (notify) notify('generation_stability', { message: `Stability: generating ${target} tokens…` });
    const samples = [];
    for (let repeat = 1; repeat <= minimumSamples; repeat += 1) {
      try {
        checkpoint();
        const testResult = await hostTestService.testModelOnHost(modelName, hostUrl, {
          maxPromptTokens: settings.maxPromptTokens,
          numPredict: target,
          numCtx,
          promptWorkloadMode: 'fixed',
          timeoutMs: settings.testTimeoutSec * 1000,
          benchmarkClaim: claimIdentity,
          assertClaimActive: checkpoint,
          signal
        });
        checkpoint();
        samples.push({
          repeat,
          status: testResult.status === 'pass' ? 'pass' : 'error',
          tokensPerSec: testResult.tokensPerSec,
          totalLatencyMs: testResult.latencyMs,
          error: testResult.status === 'pass' ? null : (testResult.error || testResult.status)
        });
      } catch (err) {
        if (signal?.aborted || err.retainAdmission === true
          || err.code === 'BENCHMARK_CLAIM_LOST' || err.code === 'BENCHMARK_CLAIM_STOPPED') throw err;
        logger.warn(`_runGenerationStability: ${target} tokens repeat ${repeat} failed for ${modelName} — ${err.message}`);
        samples.push({ repeat, status: 'error', tokensPerSec: null, totalLatencyMs: null, error: err.message });
      }
    }
    const passing = samples.filter(sample => sample.status === 'pass'
      && Number(sample.tokensPerSec) > 0
      && Number(sample.totalLatencyMs) > 0);
    const throughputStatistics = summarizePositiveMeasurements(passing.map(sample => sample.tokensPerSec), { minimumSamples });
    const latencyStatistics = summarizePositiveMeasurements(passing.map(sample => sample.totalLatencyMs), { minimumSamples });
    results.push({
      numPredict: target,
      tokensPerSec: throughputStatistics.p50 || 0,
      totalLatencyMs: latencyStatistics.p50 || 0,
      sampleCount: samples.length,
      passingSampleCount: passing.length,
      minimumSamples,
      samples,
      throughputStatistics,
      latencyStatistics
    });
  }

  return results;
}

/**
 * Measure cold start and hot start latency.
 * 1. Unload model (keep_alive: 0)
 * 2. Wait 2 seconds
 * 3. Cold start: timed generate call
 * 4. Hot start: immediate second generate call
 */
async function _runLoadTiming(hostUrl, modelName, { checkpoint = () => {}, signal = null, numCtx, minimumSamples: requestedSamples = 3 } = {}) {
  if (!Number.isInteger(numCtx) || numCtx <= 0) throw new Error('Load timing requires the measured context allocation');
  const minimumSamples = Math.max(3, Number(requestedSamples) || 3);
  const samples = [];
  const verifyContext = async () => {
    const loaded = await listRunning(hostUrl, { timeoutMs: 10000, signal });
    checkpoint();
    const resident = (loaded?.models || []).find(entry => isSameOllamaModel(entry?.name || entry?.model, modelName));
    if (Number(resident?.context_length) !== numCtx) {
      throw new Error(`Load timing context mismatch: requested ${numCtx}, observed ${resident?.context_length ?? 'unknown'}`);
    }
  };
  const abortableDelay = () => new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const finish = (callback) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const timer = setTimeout(() => finish(resolve), 2000);
      const abort = () => {
        clearTimeout(timer);
        finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error('Profiler claim stopped')));
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  for (let repeat = 1; repeat <= minimumSamples; repeat += 1) {
    let unloadPending = false;
    try {
      checkpoint();
      unloadPending = true;
      await generate(hostUrl, { model: modelName, keep_alive: 0, stream: false }, { timeoutMs: 10000, signal });
      unloadPending = false;
      checkpoint();
      await abortableDelay();
      checkpoint();
      const afterUnload = await listRunning(hostUrl, { timeoutMs: 10000, signal });
      const stillResident = (afterUnload?.models || []).some(entry => isSameOllamaModel(entry?.name || entry?.model, modelName));
      if (stillResident) throw Object.assign(new Error('Cold-load sample invalid: model remained resident after unload'), { code: 'COLD_UNLOAD_NOT_ATTESTED' });

      const coldStart = Date.now();
      const request = { model: modelName, prompt: 'Hi', stream: false, think: false, options: { num_ctx: numCtx, num_predict: 1, temperature: 0, seed: 7 } };
      const coldResponse = await generate(hostUrl, request, { timeoutMs: 120000, signal });
      checkpoint();
      const coldLoadMs = jsonMutationDuration(coldResponse, Date.now() - coldStart);
      await verifyContext();
      const hotStart = Date.now();
      const hotResponse = await generate(hostUrl, request, { timeoutMs: 30000, signal });
      checkpoint();
      const hotLoadMs = jsonMutationDuration(hotResponse, Date.now() - hotStart);
      await verifyContext();
      samples.push({ repeat, status: 'pass', unloadVerified: true, contextVerified: true, numCtx, coldLoadMs, hotLoadMs });
    } catch (err) {
      if (signal?.aborted || err.code === 'BENCHMARK_CLAIM_LOST' || err.code === 'BENCHMARK_CLAIM_STOPPED') throw err;
      if (unloadPending) {
        err.retainAdmission = true;
        err.code = err.code || 'OLLAMA_UNLOAD_TERMINALITY_UNKNOWN';
        throw err;
      }
      logger.warn(`_runLoadTiming: repeat ${repeat} failed for ${modelName} — ${err.message}`);
      samples.push({ repeat, status: 'error', unloadVerified: false, coldLoadMs: null, hotLoadMs: null, error: err.message });
    }
  }
  const passing = samples.filter(sample => sample.status === 'pass' && sample.unloadVerified === true);
  const coldStatistics = summarizePositiveMeasurements(passing.map(sample => sample.coldLoadMs), { minimumSamples });
  const hotStatistics = summarizePositiveMeasurements(passing.map(sample => sample.hotLoadMs), { minimumSamples });
  return {
    coldLoadMs: coldStatistics.p50,
    hotLoadMs: hotStatistics.p50,
    numCtx,
    contextVerified: passing.length === minimumSamples && passing.every(sample => sample.contextVerified === true),
    unloadVerified: passing.length === minimumSamples,
    sampleCount: samples.length,
    passingSampleCount: passing.length,
    minimumSamples,
    samples,
    coldStatistics,
    hotStatistics
  };
}

module.exports = { _detectSpill, _curveRequestTimeoutMs, _curveContext, _runThroughputCurve, _runGenerationStability, _runLoadTiming };
