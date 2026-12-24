'use strict';
const hostTestService = require('../hostTestService');
const { showModel } = require('../../clients/ollamaClient');
const { resolveModelNumCtxDetails } = require('../modelContextResolver');
const { profileThinkingBehavior } = require('./thinkingProfileService');
const { _captureHardwareSnapshot, _buildHardwareTelemetry } = require('./profilerHardwareSnapshots');
const { _buildProfilerCapabilities, fullPhaseRepeatCount } = require('./profilerQualification');
const { _detectSpill } = require('./profilerMeasurementPhases');
const { _median, summarizeThroughputSamples, _sampleFromResult } = require('./profilerStatistics');
const { measureFirstTokenAfterSilence } = require('./firstTokenSamples');
const logger = require('../../../config/logger');

/**
 * `knownThinking` and `priorHardwareSnapshots` come from an earlier pass of the
 * same run: the baseline measured again at the verified context keeps the
 * thinking profile and the telemetry already taken.
 */
async function measureInitialProfile({
  modelName, hostId, hostUrl, depth, residentCtx, settings, checkpoint, notify, claimIdentity, signal,
  knownThinking = null, priorHardwareSnapshots = null
}) {
  const hardwareSnapshots = Array.isArray(priorHardwareSnapshots) ? [...priorHardwareSnapshots] : [];
  if (!priorHardwareSnapshots) {
    const initialHardware = await _captureHardwareSnapshot(hostId, 'before_profile', settings);
    if (initialHardware) hardwareSnapshots.push(initialHardware);
  }

  // Preserve the context of an already-loaded model. Falling back to model
  // metadata is appropriate only when there is no resident runtime to retain.
  let previousCtx = residentCtx;
  if (!previousCtx) {
    try {
      const showData = await showModel(hostUrl, modelName, { signal });
      const paramLines = (showData.parameters || '').split('\n');
      const ctxLine = paramLines.find(l => /^\s*num_ctx\b/i.test(l));
      if (ctxLine) {
        const val = parseInt(ctxLine.replace(/^\s*num_ctx\s+/i, ''), 10);
        if (Number.isFinite(val) && val > 0) {
          previousCtx = { num_ctx: val, source: 'modelfile' };
        }
      }
      // Fall back to model_info context_length (native architecture max)
      if (!previousCtx) {
        const mi = showData.model_info || {};
        const ctxKey = Object.keys(mi).find(k => k.endsWith('.context_length'));
        if (ctxKey && Number.isFinite(mi[ctxKey]) && mi[ctxKey] > 0) {
          previousCtx = { num_ctx: mi[ctxKey], source: 'model_architecture' };
        }
      }
    } catch (err) {
      if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : err);
      logger.debug(`Could not read Modelfile context for ${modelName}: ${err.message}`);
    }
  }
  // Last resort: resolution chain
  if (!previousCtx) {
    try {
      previousCtx = await resolveModelNumCtxDetails(modelName, { targetHost: hostUrl });
    } catch (err) {
      if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : err);
      logger.debug(`Could not resolve pre-profile context for ${modelName}: ${err.message}`);
    }
  }

  // --- warmup + single throughput test ---
  // skipPriorProfileArtifacts: the materialized context profile and latest probe
  // snapshot are exactly what this re-profile is about to replace. Letting
  // them dictate warm-up ctx makes re-profiling impossible whenever the
  // previous run picked an ambitious ctx the host can no longer warm up
  // within the timeout (e.g. 131072 on a 24GB host).
  notify('warmup', { message: 'Warming up model — sending test prompt…' });
  const baseTestOptions = {
    maxPromptTokens: settings.maxPromptTokens,
    numPredict: settings.numPredict,
    promptWorkloadMode: 'fixed',
    timeoutMs: settings.testTimeoutSec * 1000,
    skipPriorProfileArtifacts: true,
    benchmarkClaim: claimIdentity || null,
    assertClaimActive: checkpoint,
    signal,
    ...(residentCtx ? { numCtx: residentCtx.num_ctx } : {})
  };
  checkpoint();
  const testResult = await hostTestService.testModelOnHost(modelName, hostUrl, baseTestOptions);
  if (testResult.status !== 'pass') {
    throw new Error(`Throughput test failed: ${testResult.error || testResult.status}`);
  }

  const minimumRetainedSamples = depth === 'full'
    ? Math.max(10, Number(settings.fullRetainedSamples) || 10)
    : depth === 'standard'
      ? Math.max(5, Number(settings.standardRetainedSamples) || 5)
      : 1;
  const requestedSamples = depth === 'quick'
    ? 1
    : Math.min(26, Math.max(minimumRetainedSamples + 1, Number(settings.throughputSamples) || 0));
  // When 3+ samples are requested, drop sample 1 from CV stats: even after
  // the explicit 2-pass warm-up, the first measured run can carry KV-cache
  // settle overhead that inflates variance. With 1 or 2 samples we have no
  // budget to discard, so we keep them all.
  const discardFirst = requestedSamples >= 3;
  const throughputSamples = [_sampleFromResult(testResult, 1, discardFirst
    ? { discarded: true, discardReason: 'warmup_settle' }
    : {})];
  for (let i = 2; i <= requestedSamples; i++) {
    checkpoint();
    notify('throughput', { message: `Throughput sample ${i}/${requestedSamples} — repeat run for reliability…`, sample: i, sampleCount: requestedSamples });
    const repeat = await hostTestService.testModelOnHost(modelName, hostUrl, {
      ...baseTestOptions,
      warmup: false
    });
    throughputSamples.push(_sampleFromResult(repeat, i));
    if (repeat.status !== 'pass') {
      logger.warn(`Throughput repeat sample failed for ${modelName} on ${hostId}`, { sample: i, error: repeat.error || repeat.status });
    }
  }
  let measurementQuality = summarizeThroughputSamples(throughputSamples, { minimumRetainedSamples });
  // A model that generated tokens without streaming any has an unmeasured
  // first token; time it on samples that leave room for its first text.
  const firstToken = await measureFirstTokenAfterSilence({
    modelName, hostUrl, throughputSamples, testOptions: baseTestOptions,
    sampleCount: minimumRetainedSamples, checkpoint, notify
  });
  if (firstToken) {
    measurementQuality = { ...measurementQuality, ...firstToken.summary, ttftSource: 'first_token_samples' };
  }
  const throughputHardware = await _captureHardwareSnapshot(hostId, 'after_throughput', settings);
  if (throughputHardware) {
    hardwareSnapshots.push(throughputHardware);
    const hardwareTelemetry = _buildHardwareTelemetry(hardwareSnapshots);
    if (hardwareTelemetry?.latest?.ok) {
      const hw = hardwareTelemetry.latest;
      const util = hw.utilization != null ? `GPU ${Math.round(hw.utilization)}%` : null;
      const vram = hw.vramUsedMiB != null && hw.vramTotalMiB
        ? `VRAM ${(hw.vramUsedMiB / 1024).toFixed(1)}/${(hw.vramTotalMiB / 1024).toFixed(0)}GB`
        : null;
      const parts = [util, vram, hw.pcieGen && hw.pcieWidth ? `PCIe Gen${hw.pcieGen} x${hw.pcieWidth}` : null].filter(Boolean);
      if (parts.length) {
        notify('throughput', {
          message: `Hardware: ${parts.join(' · ')}`,
          hardwareTelemetry
        });
      }
    }
  }

  const representativeTokensPerSec = measurementQuality.tokensPerSecMedian;
  if (!representativeTokensPerSec) throw new Error('No retained passing throughput sample');
  const representativeSample = throughputSamples
    .filter(sample => !sample.discarded && sample.status === 'pass' && Number(sample.tokensPerSec) > 0)
    .sort((left, right) => Math.abs(Number(left.tokensPerSec) - representativeTokensPerSec)
      - Math.abs(Number(right.tokensPerSec) - representativeTokensPerSec))[0];
  const tpsStr = Number(representativeTokensPerSec).toFixed(1);
  const ttftStr = measurementQuality.ttftP50Ms != null
    ? ` · TTFT p50 ${Math.round(measurementQuality.ttftP50Ms)}ms`
    : '';
  const pevalStr = testResult.promptEvalTokensPerSec ? ` · prompt eval ${Number(testResult.promptEvalTokensPerSec).toFixed(0)} tok/s` : '';
  notify('throughput', {
    message: `Throughput: ${tpsStr} tok/s${ttftStr}${pevalStr} · reliability ${measurementQuality.reliability}`,
    tokensPerSec: representativeTokensPerSec,
    measurementQuality,
    sampleCount: throughputSamples.length
  });

  notify('spill_detection', { message: 'Checking GPU memory offload…' });
  checkpoint();
  const spill = await _detectSpill(hostUrl, modelName, signal);
  checkpoint();
  const spillMsg = spill.verified === false
    ? 'GPU residency unknown — no-spill is not verified'
    : spill.spillDetected
    ? `Spill detected — ${spill.sizeVram && spill.sizeTotal ? Math.round(spill.sizeVram / spill.sizeTotal * 100) : '?'}% on GPU`
    : 'No spill — model placed as the host declares';
  notify('spill_detection', { message: spillMsg });
  const spillHardware = await _captureHardwareSnapshot(hostId, 'after_spill_detection', settings);
  if (spillHardware) hardwareSnapshots.push(spillHardware);

  let thinkingProfile = knownThinking || null;
  if (!thinkingProfile && settings.thinkingProbeEnabled !== false) {
    checkpoint();
    notify('thinking_behavior', { message: 'Checking think=true behavior and visible-answer safety…' });
    try {
      thinkingProfile = await profileThinkingBehavior(modelName, hostUrl, {
        depth,
        numCtx: testResult.numCtx || null,
        maxNumCtx: testResult.numCtx || undefined,
        numPredict: 512,
        timeoutMs: Math.max(60000, (Number(settings.testTimeoutSec) || 60) * 1000, require('../probePlacement').cpuProbeLimits(hostUrl).timeoutMs || 0),
        signal,
        assertClaimActive: checkpoint
      });
      checkpoint();
      notify('thinking_behavior', {
        message: `Thinking behavior: ${thinkingProfile.recommendedPolicy} (${thinkingProfile.channel}, ${thinkingProfile.supportSignal})`,
        thinking: thinkingProfile
      });
    } catch (err) {
      if (signal?.aborted || err.retainAdmission === true || err.code === 'BENCHMARK_CLAIM_LOST' || err.code === 'BENCHMARK_CLAIM_STOPPED') throw err;
      logger.warn(`Thinking behavior probe failed for ${modelName} on ${hostId}`, { error: err.message });
      thinkingProfile = {
        profiledAt: new Date(),
        apiMode: 'chat',
        supported: false,
        supportSignal: 'error',
        channel: 'error',
        visibleFinalAnswerOk: false,
        finalAnswerContractOk: false,
        thinkingOnlyResponse: false,
        runawayRisk: false,
        recommendedPolicy: 'unknown',
        recommendationReason: `thinking probe failed: ${err.message}`
      };
      notify('thinking_behavior', { message: `Thinking behavior probe failed: ${err.message}`, thinking: thinkingProfile });
    }
  }

  const initialHardwareTelemetry = _buildHardwareTelemetry(hardwareSnapshots);
  const profileData = {
    tokensPerSec: representativeTokensPerSec,
    promptEvalTokensPerSec: representativeSample?.promptEvalTokensPerSec || null,
    promptEvalDurationMs: representativeSample?.promptEvalDurationMs || null,
    ttftMs: measurementQuality.ttftP50Ms ?? null,
    ttftP50Ms: measurementQuality.ttftP50Ms ?? null,
    ttftP95Ms: measurementQuality.ttftP95Ms ?? null,
    ttftMeasurement: measurementQuality.ttftP50Ms != null ? 'streamed_wall_clock' : null,
    // Present only when the throughput samples streamed no text: the first
    // token then comes from samples with this larger decode budget.
    ...(firstToken && { firstTokenSamples: firstToken.samples, ttftNumPredict: firstToken.numPredict }),
    // Prompt eval speed and TTFT from samples that each evaluated their whole
    // prompt; profiles without it may report prefill served from Ollama's cache.
    promptIsolation: 'unique_first_line',
    comparisonPromptTokens: representativeSample?.promptTokens || null,
    comparisonPromptTargetTokens: testResult.requestedPromptTokens || null,
    contextProbeFillPct: Number(settings.contextProbeFillPct) || 80,
    comparisonWorkloadMode: testResult.promptWorkloadMode || 'fixed',
    comparisonNumCtx: testResult.numCtx || null,
    comparisonLatencyMs: _median(throughputSamples
      .filter(sample => !sample.discarded && sample.status === 'pass')
      .map(sample => sample.latencyMs)
      .filter(value => Number.isFinite(value) && value > 0)),
    optimalNumCtx: testResult.numCtx || null,
    performanceKneeContext: null,
    performanceKneeDegradationPct: Number(settings.performanceKneeDegradationThreshold) || 15,
    qualityVerifiedContext: null,
    qualityContextStatus: 'unknown',
    vramUsedMiB: testResult.vramUsedMiB || null,
    throughputSamples,
    measurementQuality,
    requiredRetainedSamples: minimumRetainedSamples,
    requiredTtftSamples: minimumRetainedSamples,
    requiredFullPhaseSamples: depth === 'full'
      ? fullPhaseRepeatCount(settings)
      : null,
    fullMaxCoefficientOfVariation: Number(settings.fullMaxCoefficientOfVariation) || 0.12,
    fullMaxRelativeCi95Width: Number(settings.fullMaxRelativeCi95Width) || 0.30,
    spill: {
      ...spill,
      // /api/ps reports offload, not the context that caused it. Attribute a
      // spill only to the throughput call's reported numCtx; if that evidence
      // is absent, keep it null rather than inventing a fallback. A spill also
      // proves no safe context; a later context probe may provide one.
      spillNumCtx: spill.spillDetected === true ? (testResult.numCtx || null) : null,
      lastSafeNumCtx: spill.verified === true && spill.spillDetected === false
        ? (testResult.numCtx || null)
        : null
    },
    profiledAt: new Date(),
    profileDepth: depth,
    thinking: thinkingProfile,
    hardwareTelemetry: initialHardwareTelemetry,
    profilerCapabilities: _buildProfilerCapabilities(depth, initialHardwareTelemetry)
  };

  return { profileData, previousCtx, hardwareSnapshots };
}

module.exports = { measureInitialProfile };
