const express = require('express');
const crypto = require('crypto');
const { normalizeModelTag } = require('../../../shared/modelNames');
const router = express.Router();
const orchestrator = require('../../src/services/profiler/profilerOrchestrator');
const hostProfileService = require('../../src/services/profiler/hostProfileService');
const modelProfileService = require('../../src/services/profiler/modelProfileService');
const { checkHost } = require('../../src/services/hostTestService');
const {
  activeProfiles,
  activeProfileQueues,
  cleanupStaleProfiles,
  cleanupStaleProfileQueues,
  listActiveProfiles,
  listActiveProfileQueues
} = require('../../src/services/profiler/activeProfileState');
const { acquireProfilerClaimLease } = require('../../src/services/profiler/profilerClaimLifecycle');
const { runJournaledProfile } = require('../../src/services/profiler/profilerRunJournal');
const { createProfileCancellation } = require('../../src/services/profiler/profileCancellation');
const contextProposalService = require('../../src/services/profiler/contextProposalService');
const { profileDepthRank } = require('../../src/services/profiler/profilerQualification');
const { projectQueue, createQueueReceipt, saveQueueReceipt, findQueueReceipt, readQueueProgress } =
  require('../../src/services/profiler/profilerQueueReceipt');
const { reservedSiblingProfiles, siblingRunner } = require('../../src/services/profiler/reservedSiblings');
const logger = require('../../config/logger');

const STEPS_BY_DEPTH = {
  quick:    ['warmup', 'throughput', 'spill_detection', 'thinking_behavior', 'saving'],
  standard: ['warmup', 'throughput', 'spill_detection', 'thinking_behavior', 'context_probe', 'saving'],
  full:     ['warmup', 'throughput', 'spill_detection', 'thinking_behavior', 'context_probe', 'throughput_curve', 'generation_stability', 'prefill_decode_matrix', 'long_context_quality', 'agent_workload', 'concurrency', 'voice_probe', 'load_timing', 'saving']
};

// Rough upper bound on how long a profile run can take — used by the
// host-preference claim so core's scheduler doesn't reap our claim mid-run.
const ESTIMATED_DURATION_MS_BY_DEPTH = {
  quick:    5  * 60 * 1000,
  standard: 30 * 60 * 1000,
  // Agent-sized prefill and the long-context quality probe add minutes per
  // 128k+ prompt on a large model.
  full:     90 * 60 * 1000
};

router.post('/scout', async (req, res) => {
  let lease;
  try {
    const { modelName, hosts } = req.body || {};
    if (!modelName || !hosts?.length) return res.status(400).json({ status: 'error', error: 'modelName and hosts[] required' });
    const admittedHosts = [];
    for (const requested of hosts) {
      if (!requested?.hostId) return res.status(400).json({ status: 'error', error: 'Each scout host requires hostId' });
      const persisted = await hostProfileService.getById(requested.hostId);
      if (!persisted?.hostUrl) return res.status(404).json({ status: 'error', error: `Host not found: ${requested.hostId}` });
      admittedHosts.push({ hostId: persisted.hostId || requested.hostId, hostUrl: persisted.hostUrl });
    }
    lease = await acquireProfilerClaimLease(
      admittedHosts.map(host => host.hostUrl),
      `profiler-scout-${crypto.randomBytes(8).toString('hex')}`,
      ESTIMATED_DURATION_MS_BY_DEPTH.quick
    );
    const data = await orchestrator.scout(modelName, admittedHosts, {
      journalLease: lease,
      assertClaimActive: lease.assertActive,
      claimIdentityFor: hostUrl => lease.identityFor(hostUrl),
      signal: lease.signal
    });
    await lease.finalize();
    lease = null;
    res.json({ status: 'success', data });
  } catch (err) {
    if (lease && err.retainAdmission === true) {
      await lease.abandon(err);
      lease = null;
    }
    res.status(err.statusCode || 500).json({ status: 'error', error: err.message, code: err.code || null });
  }
  finally {
    if (lease) {
      await lease.finalize().catch(error => logger.error('Scout lease finalization failed', { error: error.message }));
    }
  }
});

router.post('/profile', async (req, res) => {
  try {
    const { modelName, hostId, depth, driverPreparationId } = req.body;
    if (!modelName || !hostId) return res.status(400).json({ status: 'error', error: 'modelName and hostId required' });
    const chosenDepth = depth || 'standard';
    if (!STEPS_BY_DEPTH[chosenDepth]) return res.status(400).json({ status: 'error', error: 'depth must be quick, standard, or full' });
    const host = await hostProfileService.getById(hostId);
    if (!host) return res.status(404).json({ status: 'error', error: 'Host not found' });
    if (driverPreparationId && (host.gpuDriverPreparation?.requestId !== driverPreparationId
      || host.gpuDriverPreparation.state !== 'prepared'
      || !host.gpuDriverPreparation.manifest.some(entry => entry.modelName === normalizeModelTag(modelName)))) {
      return res.status(409).json({ status: 'error', error: 'Exact prepared model scope required' });
    }

    cleanupStaleProfiles();

    // Guard: reject concurrent profile jobs on the same host
    for (const [existingId, job] of activeProfiles) {
      if (job.hostId === hostId && job.status === 'running') {
        return res.status(409).json({
          status: 'error',
          error: `Host ${hostId} already has an active profile job (${job.modelName}, id=${existingId}). Wait for it to complete or check /pipeline/profile/active.`
        });
      }
    }

    const profileId = crypto.randomBytes(8).toString('hex');
    const steps = STEPS_BY_DEPTH[chosenDepth];
    const claimBatchId = `profile-${profileId}`;
    const estimatedDurationMs = ESTIMATED_DURATION_MS_BY_DEPTH[chosenDepth];

    // Register the tracker BEFORE the first await so a concurrent POST for the
    // same host hits the guard above instead of racing past it (the guard and
    // this set must happen in the same synchronous slice).
    const tracker = {
      status: 'running',
      modelName,
      hostId,
      hostUrl: host.hostUrl,
      depth: chosenDepth,
      currentStep: steps[0],
      statusMessage: 'Claiming host…',
      stepsCompleted: 0,
      stepsTotal: steps.length,
      steps,
      metrics: {},
      startedAt: Date.now(),
      result: null,
      error: null
    };
    // Reserve the slot NOW, synchronously — no await sits between the
    // concurrent-profile guard above and this set, so two simultaneous
    // /profile requests for the same host can no longer both pass the guard
    // (TOCTOU: previously the claim await sat between check and set).
    activeProfiles.set(profileId, tracker);

    // Claim the host before we touch it. Without this, core's scheduler keeps
    // restoring the pinned default model in parallel with the profiler's
    // unload/load sequence — the warm-up generate gets queued behind a pinned
    // reload and times out. Claim flips host status to "benchmarking", which
    // the scheduler treats as hands-off until we release it.
    //
    // A rejected claim or an unavailable Core claim authority is a hard stop.
    // Profiling without a proven lease could unload another batch's working
    // set or race the scheduler while it restores pinned defaults.
    let lease;
    try {
      lease = await acquireProfilerClaimLease([host.hostUrl], claimBatchId, estimatedDurationMs, {
        onFatal: err => {
          tracker.status = 'failed';
          tracker.error = err.message;
          tracker.statusMessage = 'Host claim lost; draining current operation';
        }
      });
    } catch (err) {
      activeProfiles.delete(profileId);
      return res.status(err.statusCode || 503).json({ status: 'error', error: err.message, code: err.code || 'PROFILER_CLAIM_UNAVAILABLE' });
    }
    tracker.statusMessage = 'Starting…';
    // A cancel aborts an abortable in-flight request and the run journal waits
    // for Ollama's stop proof; otherwise it stops at the next checkpoint.
    const cancellation = createProfileCancellation({ hostUrl: host.hostUrl, parentSignal: lease.signal });
    tracker.cancellation = cancellation;

    // Fire-and-forget
    runJournaledProfile(lease, { hostId, hostUrl: host.hostUrl, modelName }, () => orchestrator.profile(modelName, hostId, host.hostUrl, chosenDepth, {
      assertClaimActive: () => {
        lease.assertActive();
        cancellation.assertNotCancelled();
      },
      claimIdentity: lease.identityFor(host.hostUrl),
      driverPreparationId,
      signal: cancellation.signal,
      onProgress: (step, data) => {
        const idx = steps.indexOf(step);
        if (idx >= 0) tracker.stepsCompleted = idx;
        tracker.currentStep = step;
        if (data?.message) tracker.statusMessage = data.message;
        if (data) {
          const { message, ...rest } = data;
          Object.assign(tracker.metrics, rest);
        }
      }
    }), { cancellation }).then(result => {
      lease.assertActive();
      tracker.statusMessage = 'Restoring pinned models…';
      tracker.result = result;
    }).catch(async err => {
      if (err.authorityInvalidationFailed === true || err.retainAdmission === true) {
        await lease.abandon(err).catch(abandonError => logger.error('Profile integrity fence abandon failed', {
          profileId, error: abandonError.message
        }));
      }
      tracker.error = err.message;
      // A cancelled profile reports `cancelled` once Core restored the pins.
      if (err.code === 'PROFILE_CANCELLED') {
        tracker.cancelEnded = true;
        tracker.statusMessage = err.cancelStopUnproven
          ? 'Cancelled, but Ollama did not confirm the aborted request stopped: the host stays quarantined (UNKNOWN)'
          : 'Cancelled; restoring pinned models…';
      } else tracker.status = 'failed';
      logger[tracker.cancelEnded ? 'info' : 'error']('Profile job ended', { profileId, modelName, hostId, cancelled: tracker.cancelEnded === true, error: err.message });
    }).finally(async () => {
      // Core performs a fenced restore under this exact lease and releases
      // only after pinned residency verifies.
      try {
        await lease.finalize();
        if (tracker.cancelEnded) {
          tracker.status = 'cancelled';
          tracker.statusMessage = 'Cancelled; pinned models restored';
        } else if (tracker.status === 'running') {
          tracker.status = 'completed';
          tracker.statusMessage = 'Completed';
          tracker.stepsCompleted = steps.length;
          tracker.currentStep = null;
        }
      } catch (error) {
        // An unproven cancel keeps its explanation: the host stays quarantined.
        if (tracker.cancelEnded && cancellation.status().phase === 'stop_unproven') {
          tracker.status = 'cancelled';
          return;
        }
        tracker.status = 'failed';
        tracker.error = error.message;
      }
    });

    res.json({ status: 'success', data: { profileId } });
  } catch (err) { res.status(500).json({ status: 'error', error: err.message }); }
});

// Cancel a running profile. A direct Ollama request in flight is aborted and
// the profile ends once Ollama shows it stopped (bounded; otherwise UNKNOWN as
// before); any other request finishes first. Core then restores the pins.
router.post('/profile/:profileId/cancel', async (req, res) => {
  const tracker = activeProfiles.get(req.params.profileId);
  if (!tracker) return res.status(404).json({ status: 'error', error: 'Profile not found' });
  if (tracker.status !== 'running') return res.json({ status: 'success', data: { profileStatus: tracker.status, cancelRequested: false } });
  if (!tracker.cancellation) return res.status(409).json({ status: 'error', error: 'This profile runs in a host queue: cancel the queue' });
  tracker.cancelRequested = true;
  const cancel = await tracker.cancellation.cancel();
  if (tracker.status === 'running' && !tracker.cancelEnded) {
    tracker.statusMessage = cancel.phase === 'awaiting_stop_proof'
      ? `Cancelling: request aborted, waiting up to ${Math.round(cancel.budgetMs / 1000)} s for Ollama to confirm it stopped…`
      : 'Cancelling after the current request…';
  }
  return res.json({ status: 'success', data: { profileStatus: tracker.status, cancelRequested: true, cancel } });
});

// List active profiles (for detecting externally-started profiles)
// Must be before :profileId param route
router.get('/profile/active', (req, res) => {
  const active = listActiveProfiles();
  res.json({ status: 'success', data: { active } });
});

// The completed result carries the pin context proposal, computed once after
// Core restored the pins (lease finalized), so it compares against live pins.
async function completionProposal(tracker) {
  if (tracker.status !== 'completed' || tracker.contextProposal !== undefined) return tracker.contextProposal ?? null;
  tracker.contextProposal = await contextProposalService.getProposal({ modelName: tracker.modelName, hostId: tracker.hostId })
    .catch(error => ({ status: 'unavailable', offer: false, reason: error.message }));
  return tracker.contextProposal;
}

router.get('/profile/:profileId/progress', async (req, res) => {
  const tracker = activeProfiles.get(req.params.profileId);
  if (!tracker) return res.status(404).json({ status: 'error', error: 'Profile not found or expired' });
  const contextProposal = await completionProposal(tracker);
  res.json({ status: 'success', data: {
    profileStatus: tracker.status,
    cancelRequested: tracker.cancelRequested === true,
    cancel: tracker.cancelRequested ? tracker.cancellation?.status() ?? null : null,
    modelName: tracker.modelName,
    hostId: tracker.hostId,
    hostUrl: tracker.hostUrl || null,
    depth: tracker.depth,
    currentStep: tracker.currentStep,
    statusMessage: tracker.statusMessage,
    stepsCompleted: tracker.stepsCompleted,
    stepsTotal: tracker.stepsTotal,
    metrics: tracker.metrics,
    startedAt: tracker.startedAt,
    elapsed: Date.now() - tracker.startedAt,
    result: tracker.result,
    contextProposal,
    error: tracker.error
  }});
});

// ── Per-host profile queue ─────────────────────────────────────────────────

/**
 * Run a single profile inside a queue, populating the same activeProfiles
 * tracker the per-model UI watches so existing frontend reattach logic works.
 * Returns the profile result (resolves on success, throws on failure).
 */
async function _queueRunSingleProfile(modelName, hostId, hostUrl, depth, lease, siblingHosts, driverPreparationId, shouldPause) {
  const profileId = crypto.randomBytes(8).toString('hex');
  const steps = STEPS_BY_DEPTH[depth] || STEPS_BY_DEPTH.standard;
  lease.assertActive();

  const tracker = {
    status: 'running',
    modelName, hostId, depth,
    hostUrl,
    currentStep: steps[0],
    statusMessage: 'Starting…',
    stepsCompleted: 0,
    stepsTotal: steps.length,
    steps,
    metrics: {},
    startedAt: Date.now(),
    result: null,
    error: null,
    queued: true
  };
  activeProfiles.set(profileId, tracker);

  try {
    const result = await runJournaledProfile(lease, { hostId, hostUrl, modelName }, runSignal => orchestrator.profile(modelName, hostId, hostUrl, depth, {
      assertClaimActive: lease.assertActive,
      claimIdentity: lease.identityFor(hostUrl),
      driverPreparationId,
      signal: runSignal ? AbortSignal.any([lease.signal, runSignal]) : lease.signal,
      siblingEndpoints: siblingHosts.map(host => host.hostUrl),
      runOnSibling: siblingRunner(lease, siblingHosts),
      afterCheckpoint: () => {
        if (shouldPause()) throw Object.assign(new Error('Full profile paused at a saved checkpoint'), { code: 'PROFILE_PAUSED_AT_CHECKPOINT' });
      },
      onProgress: (step, data) => {
        const idx = steps.indexOf(step);
        if (idx >= 0) tracker.stepsCompleted = idx;
        tracker.currentStep = step;
        if (data?.message) tracker.statusMessage = data.message;
        if (data) {
          const { message, ...rest } = data;
          Object.assign(tracker.metrics, rest);
        }
      }
    }));
    tracker.status = 'completed';
    tracker.stepsCompleted = steps.length;
    tracker.currentStep = null;
    tracker.result = result;
    return { profileId, result };
  } catch (err) {
    tracker.status = err.code === 'PROFILE_PAUSED_AT_CHECKPOINT' ? 'cancelled' : 'failed';
    tracker.error = err.message;
    throw err;
  }
}

/**
 * POST /pipeline/profile-host
 * Body: { hostId, depth?, skipRecentDays?, modelNames? }
 *   - depth: quick | standard | full (default standard)
 *   - skipRecentDays: skip current profiles at the requested depth or deeper (default 7 days; 0 = profile all)
 *   - modelNames: optional explicit list; if omitted, uses live host inventory
 */
/**
 * Start a per-host profile queue. Extracted verbatim from the POST
 * /profile-host route body so the sweep run driver (routes/benchmark/sweeps.js)
 * can reuse the EXACT same logic. Returns the queue descriptor on success;
 * throws an Error carrying `.statusCode` (and optional `.payload`) on
 * validation/conflict failures, which the route maps to an HTTP response.
 */
async function startProfileHostQueue(body = {}) {
  if (body.queueRequestId !== undefined && !/^[a-f0-9-]{36}$/.test(body.queueRequestId)) {
    throw Object.assign(new Error('Invalid queueRequestId'), { statusCode: 400, notStarted: true });
  }
  const { hostId, depth, skipRecentDays, driverPreparationId } = body;
  let { modelNames } = body;
  if (!hostId) throw Object.assign(new Error('hostId is required'), { statusCode: 400, notStarted: true });

  const host = await hostProfileService.getById(hostId);
  if (!host) throw Object.assign(new Error('Host not found'), { statusCode: 404, notStarted: true });

  if (driverPreparationId) {
    if (host.gpuDriverPreparation?.requestId !== driverPreparationId || host.gpuDriverPreparation.state !== 'prepared') {
      throw Object.assign(new Error('Exact driver preparation required'), { statusCode: 409 });
    }
    modelNames = (modelNames || host.gpuDriverPreparation.manifest.map(entry => entry.modelName)).map(normalizeModelTag);
    const scope = new Set(host.gpuDriverPreparation.manifest.map(entry => entry.modelName));
    if (modelNames.some(name => !scope.has(name))) throw Object.assign(new Error('Model outside prepared scope'), { statusCode: 409 });
  }
  cleanupStaleProfiles();
  cleanupStaleProfileQueues();

  if (body.queueRequestId && [...activeProfileQueues.values()].some(q => q.queueRequestId === body.queueRequestId)) {
    throw Object.assign(new Error('This Core request already has a Profiler receipt; reconcile the original queue'), { statusCode: 409 });
  }
  if (await findQueueReceipt(body.queueRequestId)) {
    throw Object.assign(new Error('This Core request already has a saved Profiler receipt; reconcile the original queue'), { statusCode: 409 });
  }

  // Reject if host already has an active profile (single or queued)
  for (const [existingId, job] of activeProfiles) {
    if (job.hostId === hostId && job.status === 'running') {
      throw Object.assign(new Error(`Host ${hostId} already has an active profile job (${job.modelName}, id=${existingId}). Wait for it to complete before queueing.`), { statusCode: 409, notStarted: true });
    }
  }
  for (const [existingId, q] of activeProfileQueues) {
    if (q.hostId === hostId && q.status === 'running') {
      throw Object.assign(new Error(`Host ${hostId} already has an active profile queue (id=${existingId}).`), { statusCode: 409, notStarted: true });
    }
  }

  // Reserve the queue slot BEFORE the first await below so a concurrent
  // start for the same host hits the guard above instead of racing past it.
  // Validation failures delete the reservation.
  const queueId = crypto.randomBytes(8).toString('hex');
  const chosenDepth = STEPS_BY_DEPTH[depth] ? depth : 'standard';
  const skipDays = driverPreparationId ? 0 : Number.isFinite(Number(skipRecentDays)) ? Number(skipRecentDays) : 7;
  const tracker = {
    queueId,
    queueRequestId: body.queueRequestId || null,
    launchConfirmed: false,
    hostId,
    hostUrl: host.hostUrl,
    hostName: host.displayName || hostId,
    depth: chosenDepth,
    skipRecentDays: skipDays,
    status: 'running',
    cancelled: false,
    currentIndex: 0,
    total: 0,
    models: [],
    skippedRecent: [],
    startedAt: Date.now(),
    finishedAt: null,
    summary: null,
    error: null
  };
  activeProfileQueues.set(queueId, tracker);

  let candidates;
  let notOnHost = [];
  let skippedRecent = [];
  try {
    // Resolve model list and intersect with host inventory to drop ghosts
    const probe = await checkHost(host.hostUrl);
    if (!probe.available) throw Object.assign(new Error(`Host unreachable: ${probe.error}`), { statusCode: 503 });
    const inventory = new Set((probe.models || []).map(String));
    if (Array.isArray(modelNames) && modelNames.length) {
      const requested = modelNames.map(String);
      candidates = requested.filter(n => inventory.has(n));
      notOnHost = requested.filter(n => !inventory.has(n));
    } else {
      candidates = [...inventory];
    }
    if (!candidates.length) {
      throw Object.assign(new Error(notOnHost.length
        ? `None of the requested models are on this host (${notOnHost.length} not found)`
        : 'No models to profile on this host'), { statusCode: 400, payload: { notOnHost } });
    }

    // Skip-recent filter
    const cutoffMs = skipDays > 0 ? Date.now() - skipDays * 24 * 60 * 60 * 1000 : null;
    if (cutoffMs) {
      const profiles = await modelProfileService.getAll();
      const profileMap = new Map(profiles.map(p => [p.name, p]));
      const unfinished = chosenDepth === 'full'
        ? await require('../../src/services/profiler/profilerStageCheckpoint').listUnfinishedFullModels(hostId, candidates)
        : new Set();
      candidates = candidates.filter(name => {
        if (unfinished.has(name)) return true;
        const p = profileMap.get(name);
        const readiness = p?.readiness instanceof Map ? Object.fromEntries(p.readiness) : (p?.readiness || {});
        const entry = readiness?.[hostId];
        if (entry?.profiledAt && entry.stale !== true
          && profileDepthRank(entry.profileDepth) >= profileDepthRank(chosenDepth)
          && new Date(entry.profiledAt).getTime() >= cutoffMs) {
          skippedRecent.push(name);
          return false;
        }
        return true;
      });
    }
    if (!candidates.length) {
      throw Object.assign(new Error(`All models on this host were profiled within the last ${skipDays} days. Pass skipRecentDays:0 to force re-profiling.`), { statusCode: 400, payload: { skippedRecent } });
    }
  } catch (err) {
    activeProfileQueues.delete(queueId);
    err.notStarted = true; // Inventory/filtering only; no native claim or model run yet.
    throw err;
  }

  tracker.total = candidates.length;
  tracker.models = candidates.map(name => ({ name, status: 'pending', error: null, startedAt: null, finishedAt: null }));
  tracker.skippedRecent = skippedRecent;

  const queueDurationMs = (ESTIMATED_DURATION_MS_BY_DEPTH[chosenDepth] || ESTIMATED_DURATION_MS_BY_DEPTH.standard)
    * Math.max(1, candidates.length);
  let lease;
  let siblingHosts = [];
  try {
    if (chosenDepth === 'full') siblingHosts = await reservedSiblingProfiles(tracker.queueRequestId, host.hostUrl);
    lease = await acquireProfilerClaimLease([host.hostUrl, ...siblingHosts.map(peer => peer.hostUrl)], `profiler-queue-${queueId}`, queueDurationMs, {
      onFatal: err => {
        tracker.cancelled = true;
        tracker.error = err.message;
      }
    });
    lease.assertActive();
  } catch (err) {
    activeProfileQueues.delete(queueId);
    throw err;
  }
  tracker.launchConfirmed = true;
  try {
    await createQueueReceipt(tracker);
  } catch (error) {
    activeProfileQueues.delete(queueId);
    await lease.finalize();
    throw error;
  }

  // Fire-and-forget driver
  (async () => {
    for (let i = 0; i < tracker.models.length; i++) {
      if (tracker.cancelled) break;
      const slot = tracker.models[i];
      tracker.currentIndex = i;
      slot.status = 'running';
      slot.startedAt = Date.now();
      try {
        lease.assertActive();
        await _queueRunSingleProfile(slot.name, hostId, host.hostUrl, chosenDepth, lease, siblingHosts, driverPreparationId,
          () => tracker.pauseAtCheckpoint === true);
        slot.status = 'completed';
      } catch (err) {
        slot.status = err.code === 'PROFILE_PAUSED_AT_CHECKPOINT' ? 'cancelled' : 'failed';
        slot.error = err.message;
        if (err.authorityInvalidationFailed === true || err.retainAdmission === true) {
          await lease.abandon(err);
          tracker.error = err.message;
          tracker.cancelled = true;
          logger.error('Profile queue: authority invalidation failed, holding fences for TTL recovery', {
            hostId, model: slot.name, error: err.message
          });
        } else if (err.code === 'BENCHMARK_CLAIM_LOST' || err.code === 'BENCHMARK_CLAIM_STOPPED') {
          // The host is reserved by another job; every remaining model targets
          // the same host, so stop instead of failing them one by one.
          tracker.error = err.message;
          tracker.cancelled = true;
          logger.warn('Profile queue: host claim rejected, stopping queue', { hostId, model: slot.name, reason: err.reason });
        } else {
          logger.warn('Profile queue: model failed, continuing', { hostId, model: slot.name, error: err.message });
        }
      } finally {
        slot.finishedAt = Date.now();
        await saveQueueReceipt(tracker);
      }
    }
    tracker.finishedAt = Date.now();
    const completed = tracker.models.filter(m => m.status === 'completed').length;
    const failed = tracker.models.filter(m => m.status === 'failed').length;
    const skipped = tracker.models.filter(m => ['pending', 'cancelled'].includes(m.status)).length;
    tracker.summary = { total: tracker.models.length, completed, failed, skipped };
    tracker.status = tracker.cancelled ? 'cancelled' : (failed && !completed ? 'failed' : 'completed');
    await saveQueueReceipt(tracker);
    await lease.finalize();
  })().catch(async err => {
    tracker.status = 'failed';
    tracker.error = err.message;
    tracker.finishedAt = Date.now();
    logger.error('Profile queue driver crashed', { queueId, error: err.message });
    await lease.finalize().catch(releaseErr => logger.warn('Profile queue claim finalization failed', { queueId, error: releaseErr.message }));
    await saveQueueReceipt(tracker).catch(saveErr => logger.warn('Profile queue receipt unavailable', { queueId, error: saveErr.message }));
  });

  return { queueId, queueRequestId: tracker.queueRequestId, hostId, depth: chosenDepth, total: candidates.length, models: candidates, skippedRecent, notOnHost };
}

router.post('/profile-host', async (req, res) => {
  try {
    const data = await startProfileHostQueue(req.body || {});
    res.json({ status: 'success', data });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code === 500) logger.error('Profile queue start failed', { error: err.message });
    // A second caller can encounter its own live/terminal queue: that is a
    // receipt to reconcile, never proof that this intent did not start.
    const existing = [...activeProfileQueues.values()].some(q => q.queueRequestId && q.queueRequestId === req.body?.queueRequestId);
    const launchReceipt = !existing && require('../../../shared/queueLaunchReceipt.cjs').refusal(req.body?.queueRequestId, 'profiler', err);
    try {
      await require('../../../shared/queueLaunchReceipt.cjs').publishRefusal(launchReceipt, req.body?.queueDispatchId,
        (path, body) => require('../../src/clients/coreApiClient').coreRequest(path, { method: 'POST', body: JSON.stringify(body) }));
    } catch (error) { logger.warn('Profiler refusal awaits Core receipt reconciliation', { queueRequestId: req.body?.queueRequestId, error: error.message }); }
    res.status(code).json({ status: 'error', error: err.message, ...(err.payload || {}), ...(launchReceipt && { launchReceipt }) });
  }
});

/** GET /pipeline/profile-host/active — running per-host profile queues */
router.get('/profile-host/active', async (req, res) => {
  if (req.query.queueRequestId && !/^[a-f0-9-]{36}$/.test(req.query.queueRequestId)) return res.status(400).json({ status: 'error', error: 'Invalid queueRequestId' });
  // A launch reply can be lost after a quick queue already finished. Keep the
  // ordinary active list unchanged; exact identity lookup includes terminal rows.
  cleanupStaleProfileQueues();
  const active = req.query.queueRequestId
    ? [...activeProfileQueues.entries()].filter(([, tracker]) => tracker.queueRequestId === req.query.queueRequestId)
      .map(([queueId, tracker]) => ({ queueId, queueRequestId: tracker.queueRequestId, hostId: tracker.hostId }))
    : listActiveProfileQueues();
  try {
    if (req.query.queueRequestId && !active.length) {
      const prior = await findQueueReceipt(req.query.queueRequestId);
      if (prior) active.push(prior);
    }
    res.json({ status: 'success', data: { active } });
  } catch {
    res.status(503).json({ status: 'error', error: 'Profiler queue receipt is unavailable' });
  }
});

/** GET /pipeline/profile-host/:queueId/progress */
router.get('/profile-host/:queueId/progress', async (req, res) => {
  const tracker = activeProfileQueues.get(req.params.queueId);
  try {
    const data = tracker ? projectQueue(tracker) : await readQueueProgress(req.params.queueId);
    if (!data) return res.status(404).json({ status: 'error', error: 'Queue not found or expired' });
    return res.json({ status: 'success', data });
  } catch {
    return res.status(503).json({ status: 'error', error: 'Profiler queue receipt is unavailable' });
  }
});

/** POST /pipeline/profile-host/:queueId/cancel — stop after the model or an explicitly requested Full checkpoint. */
router.post('/profile-host/:queueId/cancel', (req, res) => {
  const tracker = activeProfileQueues.get(req.params.queueId);
  if (!tracker) return res.status(404).json({ status: 'error', error: 'Queue not found or expired' });
  if (tracker.status !== 'running') {
    return res.json({ status: 'success', data: { queueStatus: tracker.status, cancelled: tracker.cancelled } });
  }
  tracker.cancelled = true;
  if (tracker.depth === 'full' && req.body?.afterCheckpoint === true) tracker.pauseAtCheckpoint = true;
  res.json({ status: 'success', data: { queueStatus: 'running', cancelled: true } });
});

router.post('/full', async (req, res) => {
  let lease;
  try {
    const { modelName } = req.body;
    if (!modelName) return res.status(400).json({ status: 'error', error: 'modelName required' });
    const hosts = await hostProfileService.getAll();
    const onlineHosts = hosts.filter(h => h.status === 'online');
    if (!onlineHosts.length) return res.status(400).json({ status: 'error', error: 'No online hosts' });
    lease = await acquireProfilerClaimLease(
      onlineHosts.map(host => host.hostUrl),
      `profiler-full-${crypto.randomBytes(8).toString('hex')}`,
      ESTIMATED_DURATION_MS_BY_DEPTH.full * Math.max(1, onlineHosts.length)
    );
    const data = await orchestrator.fullPipeline(modelName, onlineHosts, {
      journalLease: lease,
      assertClaimActive: lease.assertActive,
      claimIdentityFor: hostUrl => lease.identityFor(hostUrl),
      signal: lease.signal
    });
    lease.assertActive();
    await lease.finalize();
    lease = null;
    if (data?.completed !== true || data?.benchmarkQualified !== true) {
      return res.status(422).json({
        status: 'incomplete',
        code: 'FULL_PROFILE_INCOMPLETE',
        data
      });
    }
    res.json({ status: 'success', data });
  } catch (err) {
    if (err.authorityInvalidationFailed === true && lease) {
      await lease.abandon(err).catch(error => logger.error('Full pipeline integrity fence abandon failed', { error: error.message }));
    }
    res.status(err.statusCode || 500).json({ status: 'error', error: err.message, code: err.code || null });
  }
  finally {
    if (lease) {
      await lease.finalize().catch(error => logger.error('Full pipeline lease finalization failed', { error: error.message }));
    }
  }
});

router.post('/preflight', async (req, res) => {
  try { res.json({ status: 'success', data: await orchestrator.preflight(req.body) }); }
  catch (err) { res.status(500).json({ status: 'error', error: err.message }); }
});
module.exports = router;
// Reused by the sweep run driver (routes/benchmark/sweeps.js) for auto-profiling.
module.exports.startProfileHostQueue = startProfileHostQueue;
