'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const Run = require('../../../models/CollaborationRun');
const { matrix, STRATEGIES, prepareEvaluation } = require('./plan');
const { validateTrial } = require('./report');

const REQUEST_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{7,79}$/;
const ACTIVE = ['preparing', 'running'];
class StopRequested extends Error {}

function checkId(id) {
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) throw new Error('A stable request ID is required');
}

function requestHash({ plan, model, host, core, resumeFrom, recoverAttempt }) {
  return fingerprint({ plan, model, host, core, ...(resumeFrom && { resumeFrom }), ...(recoverAttempt && { recoverAttempt }) });
}

function released(run) {
  const id = 'collaboration-' + run._id;
  const { claim, workload } = run.release || {};
  const proof = claim?.releaseReceipt;
  return claim?.released === true && proof?.batchId === id && proof.hostUrl === run.host
    && proof.state?.claimCleared === true && proof.state.finalizerCleared === true
    && proof.verification?.verified === true && proof.verification.ready === true && proof.verification.degraded === false
    && workload?.released === true && workload.workloadId === id && workload.requestId === id
    && workload.recoveryState === 'RESTORED';
}

function ownerCancelled(run) {
  if (run.controlVersion === 1) return run.status === 'stopped' && Boolean(run.stopRequestedAt);
  // Older runners recorded a native operator cancellation as a failure.
  // Neither a failed CLI nor an expired claim is evidence of an owner stop.
  const op = run.release?.operator;
  return run.controlVersion == null && run.status === 'failed' && op?.state === 'cancelled'
    && op.queueRequestId === run._id && Boolean(op.dispatchId) && Boolean(op.finishedAt)
    && /^[a-f0-9]{64}$/.test(op.receiptSha256);
}

// Only complete matched trials are portable. The journal has hashes, not
// reusable answers, so even a finished sibling in the last trial is excluded.
function checkpoint(run) {
  if (!run || !ownerCancelled(run) || !released(run) || run.report) {
    throw new Error('Resume requires an owner stop with both exact releases');
  }
  return completeTrials(run);
}

function completeTrials(run) {
  const { plan, rows } = run;
  const pairs = matrix(plan);
  const width = STRATEGIES.length;
  const kept = Math.floor(rows.length / width);
  if (kept >= pairs.length || (rows.length && !run.contract)) throw new Error('Invalid checkpoint length or contract');
  rows.forEach((row, i) => {
    const pair = pairs[Math.floor(i / width)];
    if (pair.taskId !== row.taskId || pair.repeat !== row.repeat || pair.order[i % width] !== row.strategy
        || row.calls.some(c => !c.answerHash || !c.promptHash || c.tokensOut == null)) {
      throw new Error('Invalid checkpoint order or receipt');
    }
  });
  for (let i = 0; i < kept; i++) validateTrial(plan, rows.slice(i * width, (i + 1) * width), pairs[i]);
  const prefix = rows.slice(0, kept * width);
  const carriedCalls = prefix.flatMap(row => row.calls).filter(c => !c.reused).length;
  const discardedCalls = run.callsStarted + (run.carriedCalls ?? 0) - carriedCalls;
  const perTrial = plan.calls / pairs.length;
  const saved = prefix.filter(row => row.directSeat !== undefined).length;
  if (carriedCalls + saved !== kept * perTrial || !Number.isSafeInteger(discardedCalls)
      || discardedCalls < 0 || discardedCalls > perTrial) throw new Error('Invalid checkpoint call count');
  const { taskId, repeat } = pairs[kept];
  return { rows: prefix, contract: run.contract, progress: {
    keptTrials: kept, totalTrials: pairs.length, discardedRows: rows.length - prefix.length,
    carriedCalls, discardedCalls, remainingCalls: plan.calls - kept * perTrial,
    ...(plan.revisionPriority && { skippedSyntheses: saved, remainingCallsAreMaximum: true }),
    next: { taskId, repeat, seed: plan.seeds[repeat - 1] }
  } };
}

async function readRun(id, runs) {
  checkId(id);
  const run = await runs.findById(id).select('+host +rows +release').lean();
  if (!run) throw new Error('Unknown collaboration request ID');
  return run;
}

function verifyRequest(parent, request) {
  if (parent.requestFingerprint !== requestHash({ ...request, resumeFrom: parent.resumeFrom, recoverAttempt: parent.recoverAttempt })
      || parent.host !== request.host || parent.model !== request.model
      || fingerprint(parent.plan) !== fingerprint(request.plan)) {
    throw new Error('Resume requires the original plan, candidate, host and Core');
  }
}

// A reconciliation record is not a release. Require the exact native
// receipts, Core's independent release check and a terminal operator receipt.
function verifiedFailure(run) {
  if (run.controlVersion !== 1 || run.status !== 'failed' || run.report || !released(run)) return false;
  const { operator: op, workload, claim } = run.release;
  const proof = op?.runtime;
  const queue = op?.terminal;
  return op?.state === 'failed' && op.queueRequestId === run._id && Boolean(op.dispatchId)
    && Number.isFinite(Date.parse(op.finishedAt)) && /^[a-f0-9]{64}$/.test(op.receiptSha256)
    && proof?.contract === 'agentx.operator-release/v1' && proof.authority === 'core.runtime-coordination'
    && proof.queueRequestId === run._id && proof.dispatchId === op.dispatchId && proof.runtimeReleased === true
    && queue?.authority === 'operator-attestation' && queue.operationId === op.dispatchId && queue.state === 'failed'
    && queue.receiptSha256 === op.receiptSha256 && queue.confirmation === 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED'
    && workload.kind === 'benchmark' && workload.principal === 'benchmark-service'
    && workload.hosts?.length === 1 && workload.hosts[0] === run.host
    && workload.recoveryReceipt?.contract === 'agentx.workload-recovery/v1'
    && claim.releaseReceipt.contract === 'agentx.benchmark-claim-release/v1'
    && Date.parse(claim.releaseReceipt.releasedAt) <= Date.parse(workload.releasedAt)
    && Date.parse(workload.releasedAt) <= Date.parse(proof.observedAt)
    && Date.parse(proof.observedAt) <= Date.parse(op.finishedAt);
}

async function resumeCheckpoint(id, request, runs = Run) {
  const parent = await readRun(id, runs);
  verifyRequest(parent, request);
  const base = checkpoint(parent);
  if (!request.recoverAttempt) return base;
  // Keep the original resumeFrom unique index as the dispatch fence. The
  // failed sibling contributes evidence only and cannot branch the lineage.
  const attempt = await readRun(request.recoverAttempt, runs);
  verifyRequest(attempt, request);
  if (attempt.resumeFrom !== id || !verifiedFailure(attempt)
      || (base.contract && fingerprint(attempt.contract) !== fingerprint(base.contract))
      || fingerprint(attempt.rows.slice(0, base.rows.length)) !== fingerprint(base.rows)) {
    throw new Error('Recovery requires a verified failed attempt of the same checkpoint');
  }
  return completeTrials(attempt);
}

async function status(id, runs = Run) {
  const run = await readRun(id, runs);
  const result = { id, status: run.status, callsStarted: run.callsStarted, released: released(run),
    stopRequestedAt: run.stopRequestedAt, resumeFrom: run.resumeFrom, recoverAttempt: run.recoverAttempt,
    carriedCalls: run.carriedCalls ?? 0 };
  if (run.resumeFrom && verifiedFailure(run)) result.recoverable = completeTrials(run).progress;
  if (ownerCancelled(run) && result.released) {
    const plan = run.plan;
    const current = prepareEvaluation({ ...plan, tasks: plan.tasks.map(t => t.id) }, plan.protocol);
    if (fingerprint(current.plan) !== fingerprint(plan)) throw new Error('Checkpoint plan has changed');
    result.checkpoint = checkpoint(run).progress;
    const successor = await runs.findOne({ resumeFrom: id, status: { $ne: 'failed' } }).select('_id').lean();
    if (successor) result.successor = successor._id;
  }
  return result;
}

// Owner CLI only. Never release on behalf of the process holding the claim.
async function requestStop(id, runs = Run) {
  checkId(id);
  const result = await runs.updateOne({ _id: id, controlVersion: 1, status: { $in: ACTIVE } },
    { $set: { status: 'stopping', stopRequestedAt: new Date() } });
  const current = await status(id, runs);
  if (!result.matchedCount && !current.stopRequestedAt) throw new Error('Run cannot accept an owner stop');
  return current;
}

module.exports = { REQUEST_ID, ACTIVE, StopRequested, checkId, requestHash, released, checkpoint,
  resumeCheckpoint, requestStop, status };
