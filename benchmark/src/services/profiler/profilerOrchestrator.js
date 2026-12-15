'use strict';

const hostTestService = require('../hostTestService');
const contextProbeService = require('../contextProbeService');
const { projectProbeStep } = require('../probeResidency');
const { identitiesMatch, resolveArtifactIdentity } = require('./artifactIdentityService');
const hostProfileService = require('./hostProfileService');
const settingsService = require('./settingsService');
const { _captureHardwareSnapshot, _buildHardwareTelemetry } = require('./profilerHardwareSnapshots');
const { runPrefillDecodeMatrix } = require('./prefillDecodeMatrix');
const { runVoiceProbe } = require('./voiceProbe');
const { runLongContextQualityProbe } = require('./longContextQualityProbe');
const { runAgentWorkloadProbe, PROBE_VERSION: agentWorkloadVersion } = require('./agentWorkloadProbe');
const { runConcurrencyProbe } = require('./concurrencyProbe');
const { openStageCheckpoint, inventory } = require('./profilerStageCheckpoint');
const { measureInitialProfile } = require('./profilerInitialMeasurement');
const { listRunning } = require('../../clients/ollamaClient');
const { isSameOllamaModel } = require('../../helpers/ollamaModelIdentity');
const { readCurrentModelProfile } = require('./modelProfileService');
const { readCurrentPerformance } = require('./modelPerformanceProfileService');
const logger = require('../../../config/logger');
const buddySurface = require('../benchmark/buddySurfaceEvents');
const { _formatCtx, buildContextInsight } = require('./profilerContextInsight');
const {
  summarizeThroughputSamples,
  summarizePositiveMeasurements
} = require('./profilerStatistics');
const {
  _buildProfilerCapabilities,
  contextProbeRepeatsForDepth,
  hasProfilerAuthorityReceipt,
  profileQualificationFailures
} = require('./profilerQualification');
const { persistProfileEvidence } = require('./profilerEvidencePersistence');
const {
  _detectSpill,
  _curveContext,
  _runThroughputCurve,
  _runGenerationStability,
  _runLoadTiming
} = require('./profilerMeasurementPhases');

// Context this model is pinned at on this host (Core preference), or null when
// it is not pinned or the pins are unreadable.
async function _pinnedContext(hostUrl, modelName) {
  const hostPreference = await require('./contextProposalService').loadHostPreference(hostUrl);
  const pin = (hostPreference?.pinnedModels || []).find(entry => isSameOllamaModel(entry?.model, modelName));
  return Number(pin?.contextSize) || null;
}

function agentWorkloadMessage(phase, row) {
  if (phase === 'session') {
    const answer = row.failure === 'format' ? 'format mismatch' : row.correct ? 'exact' : 'incorrect source check';
    return `Session turn ${row.turn} at ${_formatCtx(row.contextTokens)} · ${(row.latencyMs / 1000).toFixed(1)} s · ${answer}`;
  }
  if (phase === 'output') return `Structured output ${row.items} items: ${row.status} (${row.exact ?? 0}/${row.total ?? row.items} exact)`;
  if (phase === 'verification') return `Verification at ${_formatCtx(row.numCtx)}: ${row.status} (${row.found ?? 0}/${row.expected ?? '?'} found)`;
  return `Tool turn ${row.turn}: ${row.validTurns} valid, ${row.recorded} checks recorded`;
}

async function profile(modelName, hostId, hostUrl, depth = 'standard', {
  onProgress,
  assertClaimActive,
  claimIdentity,
  driverPreparationId,
  signal,
  afterCheckpoint,
  // Other endpoints of this machine that the Core reservation covers.
  siblingEndpoints = [],
  runOnSibling
} = {}) {
  const notify = typeof onProgress === 'function' ? onProgress : () => {};
  const checkpoint = typeof assertClaimActive === 'function' ? assertClaimActive : () => {};
  logger.info(`Profiling ${modelName} on ${hostId} (${depth})`);
  checkpoint();
  let residentCtx = null;
  let residents = null;
  try {
    const running = await listRunning(hostUrl, { timeoutMs: 8000, signal });
    residents = inventory(running.models);
    const resident = (running.models || []).find(model =>
      isSameOllamaModel(model.name, modelName) || isSameOllamaModel(model.model, modelName)
    );
    const value = Number(resident?.context_length);
    if (Number.isFinite(value) && value > 0) {
      residentCtx = { num_ctx: Math.floor(value), source: 'ollama_ps_resident' };
    }
  } catch (err) {
    if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : err);
    logger.debug(`Could not snapshot resident context for ${modelName}: ${err.message}`);
  }
  const artifact = await resolveArtifactIdentity(modelName, hostId, hostUrl, {
    refresh: true, ...(depth === 'full' && { refreshRuntimeSettings: true }),
    ...(driverPreparationId && { driverPreparationId })
  });
  const settings = await settingsService.getAll();
  const stages = await openStageCheckpoint({ depth, artifact, settings, residents, siblingEndpoints, notify, afterCheckpoint });
  function result(profileData, evidence) {
    if (evidence?.retainedEvidenceId) {
      notify('saved', { message: `Measurement complete — existing ${evidence.retainedProfileDepth} profile retained` });
    }
    return { modelName, hostId, artifact, evidenceId: evidence?._id || null, profile: profileData,
      ...(evidence?.retainedEvidenceId && { retainedEvidenceId: evidence.retainedEvidenceId, retainedProfileDepth: evidence.retainedProfileDepth }) };
  }
  let { profileData, previousCtx, hardwareSnapshots } = await stages.measure('throughput', () => measureInitialProfile({
    modelName, hostId, hostUrl, depth, residentCtx, settings, checkpoint, notify, claimIdentity, signal
  }));

  // --- quick: done here ---
  if (depth === 'quick') {
    notify('saving', { message: 'Saving profile to database…' });
    checkpoint();
    const evidence = await persistProfileEvidence({
      modelName, hostId, hostUrl, artifact, profileData, claimIdentity, assertClaimActive: checkpoint, signal
    });
    return result(profileData, evidence);
  }

  // --- standard: add context probe ---
  notify('context_probe', { message: 'Probing context window — resolving model limits…' });
  const probeResult = await stages.measure('context_probe', () => contextProbeService.probeModelContext(modelName, {
    hostUrl, ...require('../probePlacement').cpuProbeLimits(hostUrl),
    artifactIdentity: artifact,
    acknowledgeMaintenance: true,
    contextProbeFillPct: Number(settings.contextProbeFillPct) || 80,
    interactiveDegradationThreshold: Number(settings.interactiveDegradationThreshold),
    documentDegradationThreshold: Number(settings.documentDegradationThreshold),
    performanceKneeDegradationThreshold: Number(settings.performanceKneeDegradationThreshold),
    candidateRepeats: contextProbeRepeatsForDepth(depth, settings),
    profileDepth: depth,
    workloadId: claimIdentity?.claimBatchId,
    assertClaimActive: checkpoint,
    signal,
    onProgress: (info) => {
      if (info.type === 'resident') {
        const msg = info.tokensPerSec == null
          ? `Validating resident ${_formatCtx(info.numCtx)} context before reload…`
          : `Resident ${_formatCtx(info.numCtx)} context: ${info.tokensPerSec} tok/s ${info.passed ? '✓' : '✗'}`;
        notify('context_probe', { message: msg });
      } else if (info.type === 'baseline') {
        const msg = info.tokensPerSec == null
          ? `Measuring baseline at ${_formatCtx(info.numCtx)} ctx…`
          : `Baseline: ${info.tokensPerSec} tok/s at ${_formatCtx(info.numCtx)} ctx`;
        notify('context_probe', { message: msg });
      } else if (info.type === 'sample') {
        notify('context_probe', { message: `Measuring ${_formatCtx(info.numCtx)} ctx — sample ${info.sample}/${info.sampleCount}…` });
      } else if (info.type === 'step' && info.placementOnly) {
        const placement = info.requestSucceeded
          ? `${info.gpuSizeVram} of ${info.gpuSizeTotal} bytes in VRAM`
          : 'Placement request failed';
        notify('context_probe', { message: `Placement check at ${_formatCtx(info.numCtx)} ctx — ${placement}` });
      } else if (info.type === 'step') {
        const dropStr = info.degradationPct != null ? ` (${info.degradationPct}% drop)` : '';
        const verdict = info.passed ? '✓' : '✗';
        notify('context_probe', { message: `Testing ${_formatCtx(info.numCtx)} ctx — ${info.tokensPerSec} tok/s${dropStr} ${verdict}` });
      } else if (info.type === 'result') {
        notify('context_probe', { message: `Largest verified context: ${_formatCtx(info.testedNumCtx)} (${info.degradationPct}% throughput change)` });
      }
    }
  }));
  checkpoint();
  // A first profile measures its baseline at the context the runtime picked
  // by itself. When that load is not placed as the host declares and the
  // probe verified a smaller context, the baseline is measured again there:
  // the placement check is repeated at that context and decides alone.
  const firstLoadCtx = Number(profileData.spill?.spillNumCtx) || 0;
  const verifiedCtx = Number(probeResult.testedNumCtx) || 0;
  if (profileData.spill?.spillDetected === true && verifiedCtx > 0 && verifiedCtx < firstLoadCtx) {
    notify('throughput', {
      message: `First load at ${_formatCtx(firstLoadCtx)} ctx was not placed as the host declares — measuring the baseline again at the verified ${_formatCtx(verifiedCtx)} ctx…`
    });
    const firstLoad = profileData;
    const again = await stages.measure('throughput_at_verified_context', () => measureInitialProfile({
      modelName, hostId, hostUrl, depth, settings, checkpoint, notify, claimIdentity, signal,
      residentCtx: { num_ctx: verifiedCtx, source: 'verified_context' },
      knownThinking: firstLoad.thinking,
      priorHardwareSnapshots: hardwareSnapshots
    }));
    profileData = {
      ...again.profileData,
      // The first observation stays in the evidence beside the baseline that replaced it.
      firstLoadPlacement: {
        numCtx: firstLoadCtx,
        spillDetected: true,
        sizeTotal: firstLoad.spill.sizeTotal ?? null,
        sizeVram: firstLoad.spill.sizeVram ?? null,
        tokensPerSec: firstLoad.tokensPerSec ?? null
      }
    };
    hardwareSnapshots = again.hardwareSnapshots;
    checkpoint();
  }
  // `optimalNumCtx` is retained as a persisted compatibility field. Its value
  // is the largest verified context, not a synthetic performance tier.
  profileData.optimalNumCtx = probeResult.testedNumCtx || null;
  profileData.maxVerifiedContext = probeResult.testedNumCtx || null;
  // 'transport' marks maxVerifiedContext as a floor: the ladder stopped on a
  // client deadline or lost connection with the model fully GPU-resident, not
  // on a capacity limit. The context profile keeps any higher committed ceiling.
  profileData.contextCeilingFailureKind = probeResult.ceilingFailureKind || null;
  if (probeResult.searchUpperBound) {
    profileData.contextSearch = {
      upperBound: probeResult.searchUpperBound,
      source: probeResult.searchLimitSource,
      limitReached: probeResult.testedNumCtx === probeResult.searchUpperBound
        && probeResult.modelTheoreticalMax > probeResult.searchUpperBound
    };
  }
  profileData.recommendedInteractiveContext = probeResult.recommendedInteractiveContext || null;
  profileData.recommendedDocumentContext = probeResult.recommendedDocumentContext || null;
  profileData.performanceKneeContext = probeResult.performanceKneeContext || null;
  profileData.performanceKneeDegradationPct = Number(probeResult.performanceKneeDegradationThreshold)
    || Number(settings.performanceKneeDegradationThreshold)
    || 15;
  // A window that fits is not a window the model still reads well: only the
  // Full profile's long-context quality probe (below) verifies that.
  profileData.qualityVerifiedContext = null;
  profileData.qualityContextStatus = 'unknown';
  profileData.degradationPct = probeResult.degradationPct || null;
  profileData.contextProbeCandidateRepeats = contextProbeRepeatsForDepth(depth, settings);
  // Samples carry the co-residents observed beside the model (pin proposal evidence).
  profileData.probeSteps = (probeResult.steps || []).map(projectProbeStep);
  const contextHardware = await _captureHardwareSnapshot(hostId, 'after_context_probe', settings);
  if (contextHardware) {
    hardwareSnapshots.push(contextHardware);
    profileData.hardwareTelemetry = _buildHardwareTelemetry(hardwareSnapshots);
    profileData.profilerCapabilities = _buildProfilerCapabilities(depth, profileData.hardwareTelemetry);
  }
  // The context probe already records the largest passing point. Preserve the
  // measured value exactly; arbitrary percentage margins create a second,
  // hidden runtime context policy.
  profileData.spill.lastSafeNumCtx = probeResult.testedNumCtx || null;

  // Context insight: compare what was configured vs what probe discovered
  if (previousCtx?.num_ctx) {
    const discovered = profileData.maxVerifiedContext;
    profileData.contextInsight = buildContextInsight(previousCtx.num_ctx, previousCtx.source, discovered);
    if (profileData.contextInsight?.upgradeAvailable) {
      logger.info(`Context upgrade available for ${modelName} on ${hostId}: ${profileData.contextInsight.recommendation}`);
    }
  }

  if (depth === 'standard') {
    notify('saving', { message: 'Saving profile to database…' });
    checkpoint();
    const evidence = await persistProfileEvidence({
      modelName, hostId, hostUrl, artifact, profileData, claimIdentity, assertClaimActive: checkpoint, signal
    });
    notify('saved', { message: `Profile saved for exact artifact ${modelName}` });
    return result(profileData, evidence);
  }

  // --- full: add throughputCurve + generationStability + loadTiming ---
  const maxCtx = profileData.maxVerifiedContext;
  const curveCtx = _curveContext(maxCtx, await _pinnedContext(hostUrl, modelName));
  checkpoint();
  notify('throughput_curve', { message: curveCtx.source === 'pin'
    ? `Running throughput curve across 5 context fills of the pinned ${_formatCtx(curveCtx.numCtx)} (verified max ${_formatCtx(maxCtx)})…`
    : `Running throughput curve across 5 context fills (max ${_formatCtx(maxCtx)})…` });
  checkpoint();
  profileData.throughputCurve = await stages.measure('throughput_curve', () =>
    _runThroughputCurve(hostUrl, modelName, curveCtx.numCtx, settings, notify, { checkpoint, claimIdentity, signal }));
  notify('generation_stability', { message: 'Testing generation stability at 64/256/512 output tokens…' });
  checkpoint();
  profileData.generationStability = await stages.measure('generation_stability', () =>
    _runGenerationStability(hostUrl, modelName, maxCtx, settings, notify, { checkpoint, claimIdentity, signal }));
  notify('prefill_decode_matrix', { message: 'Running fixed prefill/decode matrix…' });
  profileData.prefillDecodeMatrix = await stages.measure('prefill_decode_matrix', () => runPrefillDecodeMatrix(hostUrl, modelName, {
    stageCheckpoint: stages,
    warmup: true,
    safeNumCtx: profileData.spill?.lastSafeNumCtx || maxCtx,
    timeoutMs: require('../probePlacement').residencyTimeoutMs(hostUrl, Math.max(120000, (Number(settings.testTimeoutSec) || 60) * 1000)),
    assertClaimActive: checkpoint,
    signal,
    repeats: profileData.requiredFullPhaseSamples,
    captureTelemetry: ({ prefillTokens, decodeTokens, repeat }) => _captureHardwareSnapshot(
      hostId,
      `matrix_${prefillTokens}p_${decodeTokens}d_r${repeat}`,
      settings
    ),
    longPrefill: {
      timeoutMs: require('../probePlacement').residencyTimeoutMs(hostUrl, contextProbeService.getConfig().timeoutMs),
      onProgress: ({ index, total, size }) => notify('prefill_decode_matrix', {
        message: `Agent-sized prefill ${index}/${total} — ${_formatCtx(size.numCtx)}: ${size.status === 'pass'
          ? `${size.prefillTokensPerSec} tok/s, first token ${Math.round(size.ttftMs)} ms` : size.status}`,
      }),
    },
    onProgress: ({ index, total, cell }) => {
      const label = `${cell.prefillTokens}p/${cell.decodeTokens}d`;
      const detail = cell.status === 'pass'
        ? `prefill ${cell.prefillTokensPerSec ?? '?'} tok/s · decode ${cell.decodeTokensPerSec ?? '?'} tok/s`
        : cell.status;
      notify('prefill_decode_matrix', { message: `Matrix ${index}/${total} — ${label}: ${detail}` });
    }
  }));
  if (settings.longContextQualityEnabled !== false) {
    notify('long_context_quality', { message: 'Checking recall of planted facts at agent-sized contexts…' });
    checkpoint();
    profileData.longContextQuality = await stages.measure('long_context_quality', () => runLongContextQualityProbe(hostUrl, modelName, {
      maxVerifiedContext: maxCtx,
      timeoutMs: require('../probePlacement').residencyTimeoutMs(hostUrl, contextProbeService.getConfig().timeoutMs),
      signal,
      checkpoint,
      onProgress: ({ index, total, result }) => notify('long_context_quality', {
        message: `Quality ${index}/${total} — ${_formatCtx(result.numCtx)}: ${result.status}`
          + (result.score != null ? ` (${Math.round(result.score * 100)}% exact)` : ''),
      }),
    }));
    profileData.qualityVerifiedContext = profileData.longContextQuality.qualityVerifiedContext;
    profileData.qualityContextStatus = profileData.qualityVerifiedContext ? 'verified' : 'unknown';
  }
  if (settings.agentWorkloadEnabled !== false) {
    notify('agent_workload', { message: 'Measuring agent work: growing session, structured output, verification and tool turns…' });
    checkpoint();
    profileData.agentWorkload = await stages.measure('agent_workload', () => runAgentWorkloadProbe(hostUrl, modelName, {
      maxVerifiedContext: maxCtx,
      timeoutMs: require('../probePlacement').residencyTimeoutMs(hostUrl, contextProbeService.getConfig().timeoutMs),
      signal,
      checkpoint,
      onProgress: ({ phase, row }) => notify('agent_workload', { message: agentWorkloadMessage(phase, row) }),
    }), saved => saved?.version === agentWorkloadVersion);
  }
  if (settings.concurrencyEnabled !== false) {
    notify('concurrency', { message: 'Measuring speed with each co-resident model answering at the same time…' });
    checkpoint();
    const timeoutFor = url => require('../probePlacement').residencyTimeoutMs(url, contextProbeService.getConfig().timeoutMs);
    profileData.concurrency = await stages.measure('concurrency', () => runConcurrencyProbe(hostUrl, modelName, {
      timeoutMs: timeoutFor(hostUrl),
      timeoutFor,
      siblingEndpoints,
      runOnSibling,
      signal,
      checkpoint,
      onProgress: ({ index, total, pair }) => notify('concurrency', {
        message: `Concurrency ${index}/${total} with ${pair.model}${pair.endpoint === 'sibling' ? ' (other endpoint)' : ''}: ${pair.status === 'measured'
          ? `${pair.selfSlowdownPct}% slower together` : pair.status}`,
      }),
    }), () => siblingEndpoints.length === 0);
  }
  if (settings.voiceProbeEnabled !== false) {
    notify('voice_probe', { message: 'Measuring voice responsiveness: first word with a cached standing prompt…' });
    checkpoint();
    profileData.voiceProbe = await runVoiceProbe(hostUrl, modelName, {
      safeNumCtx: profileData.spill?.lastSafeNumCtx || maxCtx,
      pinnedNumCtx: curveCtx.source === 'pin' ? curveCtx.numCtx : null,
      timeoutMs: require('../probePlacement').residencyTimeoutMs(hostUrl, contextProbeService.getConfig().timeoutMs),
      signal,
      checkpoint,
      onProgress: ({ index, total, size }) => notify('voice_probe', {
        message: `Voice ${index}/${total} — ${_formatCtx(size.targetPromptTokens)} prompt: ${size.status === 'pass'
          ? `first word ${Math.round(size.warmTtftMs)} ms warm, ${Math.round(size.coldTtftMs)} ms cold` : size.status}`,
      }),
    });
  }
  notify('load_timing', { message: 'Measuring cold and hot load timing…' });
  profileData.loadTiming = await stages.measure('load_timing', () => _runLoadTiming(hostUrl, modelName, {
    checkpoint,
    signal,
    numCtx: maxCtx,
    minimumSamples: profileData.requiredFullPhaseSamples
  }));
  const fullHardware = await _captureHardwareSnapshot(hostId, 'after_full_profile', settings);
  if (fullHardware) {
    hardwareSnapshots.push(fullHardware);
    profileData.hardwareTelemetry = _buildHardwareTelemetry(hardwareSnapshots);
    profileData.profilerCapabilities = _buildProfilerCapabilities(depth, profileData.hardwareTelemetry);
  }

  const history = stages.summary();
  if (history && profileData.prefillDecodeMatrix?.cells?.some(cell => cell.status === 'error')) {
    throw Object.assign(new Error('Full profile has unfinished matrix cells. Saved measurements can resume after runtime release.'),
      { code: 'PROFILER_MATRIX_INCOMPLETE' });
  }
  if (history) profileData.stageHistory = history;
  notify('saving', { message: 'Saving profile to database…' });
  checkpoint();
  const evidence = await persistProfileEvidence({
    modelName, hostId, hostUrl, artifact, profileData, claimIdentity, assertClaimActive: checkpoint, signal
  });
  await stages.finish();
  notify('saved', { message: `Profile saved for exact artifact ${modelName}` });
  return result(profileData, evidence);
}

async function preflight(batchConfig) {
  const ready = [], profilesNeeded = [], warnings = [];
  // batchOrchestrator passes the SAME hostUrl for every model in the batch —
  // resolve each distinct URL to its hostId once instead of once per model.
  const hostIdByUrl = new Map();
  for (const model of batchConfig.models) {
    // model.host may be a hostId slug or a hostUrl depending on the caller.
    // batchOrchestrator passes hostUrl. Resolve to the hostId used by storage
    // (ModelProfile.readiness is keyed by the HostProfile slug).
    let hostId = model.host;
    let hostUrl = model.hostUrl || null;
    if (typeof hostId === 'string' && /^https?:\/\//i.test(hostId)) {
      hostUrl = hostUrl || hostId;
      if (!hostIdByUrl.has(hostUrl)) {
        const hostDoc = await hostProfileService.getByUrl(hostUrl);
        hostIdByUrl.set(hostUrl, hostDoc?.hostId || null);
      }
      hostId = hostIdByUrl.get(hostUrl);
      if (!hostId) {
        profilesNeeded.push({ ...model, profileReason: 'host_not_registered' });
        continue;
      }
    }
    if (!hostUrl && hostId) {
      const hostDoc = await hostProfileService.getById(hostId);
      hostUrl = hostDoc?.hostUrl || null;
      if (!hostUrl) {
        profilesNeeded.push({ ...model, profileReason: 'host_not_registered' });
        continue;
      }
    }
    // Carry both the resolved hostId (for DB lookups) and hostUrl (for
    // network calls) on the pushed model so runPreflight doesn't have to
    // re-resolve.
    const resolved = { ...model, host: hostId, hostUrl };

    const artifact = await resolveArtifactIdentity(model.name, hostId, hostUrl, { refresh: true });
    const profile = await readCurrentModelProfile({ name: artifact.model }, 'readiness');
    const readinessForHost = profile?.readiness instanceof Map
      ? profile.readiness.get(hostId)
      : profile?.readiness?.[hostId] || null;
    const performanceEvidence = readinessForHost?.evidenceId
      ? await readCurrentPerformance({
        _id: readinessForHost.evidenceId,
        modelName: artifact.model,
        hostId,
        active: true,
        stale: { $ne: true },
        authorityState: { $nin: ['pending_reconciliation', 'authority_invalidated'] }
      })
      : null;
    const hasProfile = ['standard', 'full'].includes(readinessForHost?.profileDepth)
      && readinessForHost?.benchmarkQualified === true
      && hasProfilerAuthorityReceipt(readinessForHost, performanceEvidence, {
        modelName: artifact.model,
        hostId
      });

    if (!hasProfile || !identitiesMatch(readinessForHost?.artifact, artifact)) {
      profilesNeeded.push({
        ...resolved,
        artifact,
        profileReason: !hasProfile ? 'missing_or_quick_profile' : 'artifact_or_runtime_drift'
      });
      continue;
    }

    if (readinessForHost?.stale) {
      profilesNeeded.push({ ...resolved, artifact, profileReason: 'profile_marked_stale' });
      continue;
    }

    ready.push({ ...resolved, artifact });
  }
  return { ready, profilesNeeded, warnings };
}

async function runPreflight(preflightResult, hostMap, { onEvent, assertClaimActive, claimIdentityFor, signal } = {}) {
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  const profileCount = preflightResult.profilesNeeded.length;
  // Rate-limited: one Buddy preflight_start for the whole reprofile pass
  // (runs before execution → not the judge/scoring critical window). The
  // per-model timeline `emit('preflight_reprofile_start', …)` is preserved
  // below; this only adds the Buddy surface signal alongside it.
  if (profileCount) {
    buddySurface.emitLifecycle(
      'preflight_start',
      `Preflight: profiling ${profileCount} exact artifact(s) before the run…`
    );
  }
  for (const model of preflightResult.profilesNeeded) {
    const hostUrl = hostMap?.[model.host] || model.hostUrl;
    assertClaimActive?.();
    await emit('preflight_reprofile_start', { model: model.name, host: hostUrl, details: { hostId: model.host, reason: model.profileReason || 'missing_profile' } });
    await profile(model.name, model.host, hostUrl, 'standard', {
      assertClaimActive,
      claimIdentity: claimIdentityFor?.(hostUrl) || null,
      signal
    });
  }
  // Pre-run only: profiling finished, batch about to execute. Suggesting
  // is allowed here (no judge/scoring active yet).
  if (profileCount) {
    buddySurface.emitLifecycle('preflight_ok', 'Exact-artifact profiling complete — starting the run.');
  }
}

const { scout, fullPipeline } = require('./profilerPipelineDriver').createProfilerPipelineDriver({ profile, hostTestService });
module.exports = {
  scout, profile, fullPipeline, preflight, runPreflight,
  _detectSpill, _runThroughputCurve, _runGenerationStability, _runLoadTiming,
  summarizeThroughputSamples,
  summarizePositiveMeasurements,
  hasProfilerAuthorityReceipt,
  profileQualificationFailures,
  _contextProbeRepeatsForDepth: contextProbeRepeatsForDepth,
  _buildProfilerCapabilities
};
