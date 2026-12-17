'use strict';

const { requestJson } = require('../helpers/crossServiceClient');
const Runtime = require('../../models/RuntimeCoordination');
const imageEvidence = require('./images/operationEvidence');
const { workerFor, candidates } = require('./images/workers');
const queue = require('./heavyWorkQueueService');
const { hosts, fail } = require('./heavyWorkQueueContract');
const { planId, planRef, planTag, batchRequest } = require('../../../shared/benchmarkBatchPlan.cjs');

async function benchmark(path) {
  const answer = await requestJson({ baseUrl: process.env.BENCHMARK_SERVICE_URL || 'http://localhost:3081',
    path, method: 'GET', timeoutMs: 10000, serviceName: 'benchmark' });
  return answer?.data ?? answer;
}
function exactHosts(job, actual) {
  if (JSON.stringify(hosts(actual)) !== JSON.stringify(job.hosts)) throw fail('Executor hosts differ from the queued request; submit a new request', 409, 'HEAVY_QUEUE_EXECUTOR_CHANGED');
}
async function preDispatch(job) {
  if (!job.executor) throw fail('No supported executor on this request', 409);
  // Inside a topology window: wait until the window has reached its mode.
  if (job.withinWindow) await require('./runtimeTopologyWindow').assertWindowReady(job);
  if (job.kind === 'other' && job.executor.mode === 'photo-processing') return require('./photos/photoProcessingQueue').preDispatch(job);
  if (job.kind === 'other' && job.executor.mode === 'plant-identify') return require('./householdPlantImportQueue').preDispatch(job);
  if (job.kind === 'transcription') {
    return require('./transcriptionExecutor').preDispatch(job);
  }
  if (job.kind === 'benchmark' && job.executor.mode === 'coverage') {
    return require('./heavyWorkQueueCoverage').preDispatch(job, { exactHosts });
  } else if (job.kind === 'benchmark') {
    const request = batchRequest(job.executor.request, { judgeRequired: true });
    if (job.executor.prepare !== true && planRef(planId(job.executor.plan), request) !== job.executor.plan) throw fail('Benchmark plan reference differs from its request', 409);
    exactHosts(job, [request.host, request.judgeHost]);
  } else if (job.kind === 'profiler' && job.executor.mode === 'pinned-fit') {
    const fit = await benchmark(`/api/profiler/fit-checks/${encodeURIComponent(job.executor.fitCheckId)}`);
    if (fit.hostId !== job.executor.hostId || fit.queueRequestId !== job.id || fit.state !== 'requested') throw fail('Pinned fit request changed', 409);
    const host = await benchmark(`/api/profiler/hosts/${encodeURIComponent(job.executor.hostId)}`);
    exactHosts(job, [host.hostUrl]);
  } else if (job.kind === 'profiler') {
    const host = await benchmark(`/api/profiler/hosts/${encodeURIComponent(job.executor.hostId)}`);
    // A Full profile may also cover the other endpoints of the same machine
    // (its concurrency probe pairs them); any other machine still refuses.
    const machine = new URL(hosts([host.hostUrl])[0]).hostname;
    exactHosts(job, [host.hostUrl, ...job.hosts.filter(url => new URL(url).hostname === machine)]);
  } else if (job.kind === 'image') {
    const config = require('./images/config').loadConfig();
    if (job.executor.mode === 'image-operation') {
      if (!config) throw fail('Image executor is not configured', 409);
      const op = await imageEvidence.dispatchBinding(job.executor);
      if (!op || op.requestHash !== job.executor.requestHash || op.state !== 'queued') throw fail('Native image request changed or was already dispatched', 409);
      // The request is bound to the worker chosen at acceptance.
      const worker = workerFor(config, op.workerUrl);
      if (!worker) throw fail('The image worker of this request is no longer configured; submit a new request', 409, 'HEAVY_QUEUE_EXECUTOR_CHANGED');
      exactHosts(job, [...worker.ollamaHosts, new URL(worker.workerUrl).origin]);
      return;
    }
    if (!config || !config.profiles[job.executor.profile || config.defaultProfile]) throw fail('Image executor is not configured', 409);
    const input = require('./images/imageService').validate(job.executor, config);
    // A planned image may run on any worker of its profile whose hosts it reserved.
    const options = candidates(config, input.profile.id);
    const matching = options.find(worker => { try { exactHosts(job, worker.ollamaHosts); return true; } catch { return false; } });
    if (!matching) exactHosts(job, options[0].ollamaHosts);
    const prior = await imageEvidence.actionIdentity(job.executor.actionKey);
    if (prior && prior.requestHash !== input.requestHash) throw fail('Image actionKey already names another request', 409);
  } else if (job.kind === 'embedding-reindex') {
    const reindex = require('./embeddingReindex');
    exactHosts(job, reindex.reindexHosts(job.executor.model));
    const { profile, build } = await reindex.readProfile();
    if (profile?.active?.model === job.executor.model && profile?.active?.dimension === job.executor.dimension) {
      throw fail('RAG already serves this embedding model', 409, 'HEAVY_QUEUE_EXECUTOR_CHANGED');
    }
    if (build && reindex.IN_PROGRESS.includes(build.status) && build.id !== job.id) throw fail('Another RAG embedding build is in progress', 409, 'HEAVY_QUEUE_CONFLICT');
  } else if (job.kind === 'topology') {
    await require('./runtimeTopologyWindow').preDispatch(job, { exactHosts });
  } else if (job.kind === 'other' && job.executor.mode === 'pipeline-report') {
    await require('./pipelineReportResume').preDispatch(job);
  } else if (!(['diagnostic', 'other'].includes(job.kind) && job.executor.mode === 'operator')
    && !(job.kind === 'other' && job.executor.mode === 'island')) {
    throw fail('This request has no supported executor', 409);
  }
}
async function observe(job) {
  if (!job.launchRefusal && job.kind === 'transcription') return require('./transcriptionExecutor').observe(job);
  let operationId = job.operation?.id;
  let receipt;
  if (job.launchRefusal) {
    const refusal = job.launchRefusal;
    if (refusal.dispatchId !== job.dispatchId || operationId !== job.dispatchId || job.operation.authority !== refusal.authority) {
      throw fail('Launch refusal belongs to another dispatch', 409);
    }
    receipt = { state: 'failed', operationId, authority: refusal.authority, refusal };
  } else if (job.preparationReceipt) {
    const prepared = job.preparationReceipt;
    if (prepared.dispatchId !== job.dispatchId || operationId !== prepared.preparedPlan
      || planRef(planId(prepared.preparedPlan), batchRequest(job.executor.request, { judgeRequired: true })) !== prepared.preparedPlan) {
      throw fail('Prepared plan belongs to another dispatch or request', 409);
    }
    receipt = { state: 'completed', operationId, ...prepared };
  } else if (job.kind === 'benchmark' && job.executor.mode === 'coverage') {
    const result = await require('./heavyWorkQueueCoverage').observe(job);
    if (!result.terminal) return result;
    operationId = result.operationId;
    const { terminal, ...nativeReceipt } = result;
    receipt = nativeReceipt;
  } else if (job.kind === 'benchmark' && job.executor.prepare === true) {
    const refusal = job.preparationRefusal;
    if (!refusal || refusal.dispatchId !== job.dispatchId || operationId !== job.dispatchId
      || job.operation.kind !== 'benchmark-preparation' || job.operation.authority !== 'operator-preparation-refusal') {
      throw fail('Preparation needs its native operator plan or refusal receipt, not a batch lookup', 409);
    }
    receipt = { state: 'failed', authority: 'operator-preparation-refusal', operationId, refusal };
  } else if (job.kind === 'benchmark') {
    const tag = planTag(planId(job.executor.plan));
    if (!operationId) {
      const result = await benchmark(`/api/benchmark/batches?tag=${encodeURIComponent(tag)}&limit=2`);
      if (result?.batches?.length !== 1) throw fail('No unique batch receipt for this request; dispatch stays uncertain', 409);
      operationId = String(result.batches[0]._id);
    }
    if (!/^[a-f0-9]{24}$/.test(operationId)) throw fail('Invalid batch receipt identity', 409);
    receipt = await benchmark(`/api/benchmark/batch/${operationId}?result_limit=1`);
    if (!receipt.tags?.includes(tag)) throw fail('Batch does not carry the queued plan identity', 409);
    if (['running', 'judging'].includes(receipt.status) || receipt.judge_status === 'running') return { operationId, terminal: false, runningConfirmed: true };
    if (!['completed', 'failed', 'cancelled', 'stopped'].includes(receipt.status)) throw fail('Batch outcome is not terminal', 409);
    receipt = { state: receipt.status === 'stopped' ? 'cancelled' : receipt.status, authority: 'benchmark.batch', operationId };
  } else if (job.kind === 'profiler' && job.executor.mode === 'pinned-fit') {
    const result = await benchmark(`/api/profiler/fit-checks/${encodeURIComponent(job.executor.fitCheckId)}`);
    if (result.queueRequestId !== job.id || result.hostId !== job.executor.hostId
      || result.state !== 'requested' && result.queueDispatchId !== job.dispatchId
      || result.id !== job.executor.fitCheckId || operationId && operationId !== result.id) throw fail('Fit receipt belongs to another request', 409);
    operationId = result.id;
    if (result.state === 'requested') return { operationId, terminal: false, awaitingDispatch: true };
    if (result.state === 'dispatching') return { operationId, terminal: false, runningConfirmed: true };
    if (result.runtimeReleased !== true || !['completed', 'failed', 'cancelled'].includes(result.state)) {
      return { operationId, terminal: false, uncertain: true };
    }
    receipt = { state: result.state, authority: 'profiler.pinned-context-fit', operationId, fit: result };
  } else if (job.kind === 'profiler') {
    if (!operationId) {
      const active = await benchmark(`/api/profiler/pipeline/profile-host/active?queueRequestId=${encodeURIComponent(job.id)}`);
      const matches = (active?.active || []).filter(item => item.queueRequestId === job.id);
      if (matches.length !== 1) throw fail('Profiler has no unique receipt; inspect its native journal before recovery', 409);
      operationId = matches[0].queueId;
    }
    const result = await benchmark(`/api/profiler/pipeline/profile-host/${encodeURIComponent(operationId)}/progress`);
    if (result.queueRequestId !== job.id || result.hostId !== job.executor.hostId) throw fail('Profiler receipt belongs to another request', 409);
    if (result.launchConfirmed === false) return { operationId, terminal: false, awaitingDispatch: true };
    if (result.queueStatus === 'running') return { operationId, terminal: false, runningConfirmed: true };
    if (result.queueStatus === 'interrupted') return { operationId, terminal: false, uncertain: true, reason: result.error };
    if (!['completed', 'failed', 'cancelled'].includes(result.queueStatus)) throw fail('Profiler outcome is not terminal', 409);
    receipt = { state: result.queueStatus, authority: 'profiler.host-queue', operationId };
  } else if (job.kind === 'image') {
    if (operationId && job.executor.operationId && operationId !== job.executor.operationId) {
      throw fail('Image receipt belongs to another operation', 409);
    }
    const result = await imageEvidence.readReceipt(job.executor.actionKey, operationId || job.executor.operationId);
    if (!result) {
      if (operationId) throw fail('Unknown image operation for this request.', 404);
      throw fail('Image receipt is unavailable; no new generation is authorized', 409);
    }
    operationId = result.id;
    // Acceptance persists the queued operation before its enrollment/dispatch
    // owner checks the fence. Discovering that row is not a launch receipt.
    if (result.state === 'queued') return { operationId, terminal: false, awaitingDispatch: true };
    if (!['completed', 'failed', 'cancelled', 'archive_failed'].includes(result.state)) return { operationId, terminal: false, uncertain: result.state === 'unknown',
      runningConfirmed: ['accepted', 'reserving', 'generating', 'archiving', 'restoring'].includes(result.state) };
    receipt = { state: result.state === 'archive_failed' ? 'failed' : result.state, authority: 'core.image-operation', operationId,
      runtimeRestored: result.runtimeRestored, artifact: result.artifact || null };
  } else if (job.kind === 'embedding-reindex') {
    const reindex = require('./embeddingReindex');
    let build;
    try { build = await reindex.readBuild(job.id); }
    catch (error) {
      // No build under this identity: the start never reached RAG, or its answer is lost.
      if (error.status === 404 || error.statusCode === 404) throw fail('RAG holds no build for this request; inspect it before recovery', 409);
      throw error;
    }
    if (build.id !== job.id || build.model !== job.executor.model || build.dimension !== job.executor.dimension) throw fail('RAG build belongs to another request', 409);
    operationId = build.id;
    const outcome = reindex.buildOutcome(build);
    if (outcome === null) return { operationId, terminal: false, runningConfirmed: true, progress: build.progress || null, buildStatus: build.status };
    if (!outcome) throw fail('RAG build outcome is not terminal', 409);
    receipt = outcome;
  } else if (job.kind === 'topology') {
    const result = await require('./runtimeTopologyWindow').observe(job);
    operationId = operationId || result.operationId;
    if (result.uncertain) return { operationId, terminal: false, uncertain: true, reason: result.reason, phase: result.phase };
    if (!result.terminal) {
      const { terminal, receipt: _receipt, uncertain, ...progress } = result;
      return { ...progress, operationId, terminal: false };
    }
    receipt = { ...result.receipt, operationId };
  } else if (job.kind === 'other' && job.executor?.mode === 'photo-processing') {
    const result = await require('./photos/photoProcessingQueue').observe(job);
    operationId = result.operationId;
    if (!result.terminal) return result;
    receipt = { operationId, state: result.state, authority: result.authority };
  } else if (job.kind === 'other' && job.executor?.mode === 'plant-identify') {
    const result = await require('./householdPlantImportQueue').observe(job);
    operationId = result.operationId;
    if (!result.terminal) return result;
    receipt = { operationId, state: result.state, authority: result.authority };
  } else if (job.kind === 'other' && job.executor?.mode === 'pipeline-report') {
    const result = await require('./pipelineReportResume').observeCampaign(job);
    if (!result.terminal) return { ...result, operationId: operationId || result.operationId };
    operationId = operationId || result.operationId;
    receipt = { state: result.state, authority: 'core.pipeline-report', operationId, outcome: result.outcome };
  } else throw fail('No executor evidence adapter on this request', 409);
  // Native owners retain release authority. A terminal result is insufficient
  // while a matching runtime admission (including UNKNOWN) remains fenced.
  const runtime = await Runtime.findById('runtime').lean();
  if ((job.preparationRefusal || job.launchRefusal || job.preparationReceipt || job.executor?.mode === 'pinned-fit'
    || require('./heavyWorkQueueCoverage').requiresRelease(job))
    && (!runtime || !Array.isArray(runtime.workloads) || !Array.isArray(runtime.inferences))) {
    throw fail('Native runtime release evidence unavailable', 503, 'HEAVY_QUEUE_RELEASE_UNAVAILABLE');
  }
  const now = new Date();
  const overlapping = [...(runtime?.workloads || []), ...(runtime?.inferences || [])]
    .filter(item => queue.runtimeOverlaps(job, item));
  const held = overlapping.length > 0;
  // An ordinary release finishes within seconds. A quarantined admission (an
  // UNKNOWN recovery, an owner whose heartbeat expired, an inference no longer
  // ACTIVE) waits for an operator, so it must not look like a run in progress.
  const quarantined = overlapping.some(item => item.recoveryState === 'UNKNOWN'
    || (item.state && item.state !== 'ACTIVE') || new Date(item.expiresAt) <= now);
  return { operationId, terminal: !held, waitingForRelease: held, uncertain: quarantined,
    ...(quarantined ? { reason: `Native outcome ${receipt.state}; its runtime admission is held in recovery quarantine and needs the operator recovery procedure` } : {}),
    ...receipt, observedAt: now.toISOString() };
}
async function reconcile(id, actor) {
  let job = await queue.get(id);
  if (!['dispatching', 'running', 'uncertain'].includes(job.state)) return job;
  if (job.kind === 'transcription' && !job.operation && !job.launchRefusal) {
    const refusal = await require('./transcriptionExecutor').unstartedRefusal(job);
    if (refusal) job = await queue.refused(id, refusal, actor, 'core-launch-refusal');
  }
  if (job.executor?.mode === 'coverage' && !job.operation && !job.launchRefusal) {
    const refusal = await require('./heavyWorkQueueCoverage').unstartedRefusal(job);
    if (refusal) job = await queue.refused(id, refusal, actor, 'benchmark-launch-refusal');
  }
  const result = await observe(job);
  if (result.awaitingDispatch) return { ...job, observation: result };
  if (!job.operation && result.operationId) job = await queue.record(id, { dispatchId: job.dispatchId, state: 'running', operationId: result.operationId }, actor);
  if (result.terminal) return queue.settle(id, result, actor);
  if (result.uncertain && job.state !== 'uncertain') return queue.record(id, { dispatchId: job.dispatchId, state: 'uncertain', reason: result.reason || 'Native executor reports an unknown outcome' }, actor);
  if (job.state === 'uncertain' && result.runningConfirmed === true && !result.uncertain && !result.waitingForRelease
    && !job.launchRefusal && !job.preparationReceipt && !job.preparationRefusal) {
    job = await queue.record(id, { dispatchId: job.dispatchId, state: 'running', operationId: result.operationId }, actor);
  }
  return { ...job, observation: result };
}

module.exports = { preDispatch, reconcile, observe };
