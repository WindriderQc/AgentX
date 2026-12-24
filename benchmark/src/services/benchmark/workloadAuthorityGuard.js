'use strict';

/**
 * The durable authority guard of a managed workload (a batch, a judge run, a
 * profiler queue). Before the workload mutates anything it records a
 * pending_reconciliation guard; on success it verifies, then resolves it.
 *
 * The guard is keyed by workload id, and some ids repeat by design: every
 * standalone judge run of a batch is `judge-batch:<batchId>`. A guard that an
 * earlier admission already resolved is therefore re-armed for the new
 * admission. A guard still pending for another admission is left alone: that
 * earlier run was never reconciled, and verifying over it would hide it.
 *
 * Moved out of benchmarkAuthorityReconciliation.js, which re-exports these.
 */

const { isDeepStrictEqual } = require('node:util');
const BenchmarkAuthorityReconciliation = require('../../../models/BenchmarkAuthorityReconciliation');
const { getWorkloadRecoveryIdentity } = require('../../clients/coreApiClient');

function pendingGuardFields(workloadKey, recovery, { batchId, phase }) {
  return {
    kind: 'workload_invalidation',
    resourceType: 'BenchmarkWorkload',
    batchId: batchId ? String(batchId) : null,
    workloadId: workloadKey,
    admissionId: recovery.admissionId,
    admissionGeneration: recovery.generation,
    admissionPrincipal: recovery.principal,
    recoveryId: recovery.recoveryId,
    recoveryRequestId: recovery.recoveryRequestId,
    phase,
    state: 'pending_reconciliation',
    reason: 'workload owner has not published a terminal authority receipt',
    attempts: 0,
    startedAt: new Date()
  };
}

async function prepareWorkloadAuthority({ workloadId, batchId = null, phase = 'workload' } = {}) {
  const workloadKey = String(workloadId || '');
  if (!workloadKey) throw new Error('workloadId is required for authority guard');
  const recovery = getWorkloadRecoveryIdentity(workloadKey);
  if (!recovery?.recoveryId || !recovery?.recoveryRequestId
    || !recovery?.admissionId || !recovery?.generation || !recovery?.principal) {
    throw new Error(`Durable recovery quarantine proof is missing for workload ${workloadKey}`);
  }
  const resultId = `workload:${workloadKey}`;
  const fields = pendingGuardFields(workloadKey, recovery, { batchId, phase });
  const rearmed = await BenchmarkAuthorityReconciliation.findOneAndUpdate(
    { resultId, state: 'resolved', admissionId: { $ne: recovery.admissionId } },
    {
      $set: fields,
      $unset: {
        compensationReceipt: '', releaseReceipt: '', resolvedAt: '', lastError: '', lastAttemptAt: '',
        ownerId: '', ownerEpoch: '', ownerClaimedAt: ''
      }
    },
    { returnDocument: 'after' }
  ).lean();
  if (rearmed) return rearmed;
  return BenchmarkAuthorityReconciliation.findOneAndUpdate(
    { resultId },
    { $setOnInsert: { resultId, ...fields } },
    { upsert: true, returnDocument: 'after' }
  ).lean();
}

async function verifyWorkloadAuthority(workloadId, receipt = {}) {
  const workloadKey = String(workloadId || '');
  const updated = await BenchmarkAuthorityReconciliation.findOneAndUpdate(
    { resultId: `workload:${workloadKey}`, workloadId: workloadKey, state: 'pending_reconciliation' },
    { $set: {
      state: 'verified',
      reason: null,
      compensationReceipt: {
        contract: 'agentx.authority-workload-terminal/v1',
        workloadId: workloadKey,
        ...receipt,
        verifiedAt: new Date().toISOString()
      }
    } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw new Error(`Workload authority guard ${workloadKey} could not be verified`);
  return updated;
}

// Core's recovery read adds only the transport marker "recovered". Compare the
// whole wire receipt, including nested timestamps which Mongo can return as Dates.
function releaseProof({ recovered, ...receipt }) {
  return JSON.parse(JSON.stringify(receipt));
}

async function resolveWorkloadAuthority(workloadId, releaseReceipt) {
  const workloadKey = String(workloadId || '');
  const identity = { resultId: `workload:${workloadKey}`, workloadId: workloadKey };
  const failure = new Error(`Workload authority guard ${workloadKey} terminal receipt could not be projected`);
  if (releaseReceipt?.released !== true
    || (releaseReceipt.workloadId !== undefined && releaseReceipt.workloadId !== workloadKey)) throw failure;

  // Older callers can supply a minimal receipt on the first write. Fence every
  // identity field we have so a late release cannot resolve a rearmed guard.
  for (const [key, value] of Object.entries({
    admissionId: releaseReceipt.admissionId, admissionGeneration: releaseReceipt.generation,
    admissionPrincipal: releaseReceipt.principal, recoveryId: releaseReceipt.recoveryId
  })) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value) throw failure;
    identity[key] = value;
  }
  const updated = await BenchmarkAuthorityReconciliation.findOneAndUpdate(
    { ...identity, state: { $in: ['verified', 'releasing'] } },
    { $set: {
      state: 'resolved',
      reason: null,
      releaseReceipt,
      resolvedAt: new Date(),
      ownerId: null,
      ownerEpoch: null,
      ownerClaimedAt: null
    } },
    { returnDocument: 'after' }
  ).lean();
  if (updated) return updated;

  // The reconciler can win the race between Core's release and our projection.
  // Only a full native proof allows an idempotent read, never another write.
  if (!identity.admissionId || !identity.admissionGeneration || !identity.admissionPrincipal
    || !identity.recoveryId || releaseReceipt.workloadId !== workloadKey
    || releaseReceipt.coordinationKind !== 'workload' || releaseReceipt.recoveryRequired !== true
    || !releaseReceipt.recoveryGeneration || releaseReceipt.recoveryState !== 'RESTORED'
    || releaseReceipt.recoveryReceipt?.contract !== 'agentx.workload-recovery/v1'
    || releaseReceipt.recoveryReceipt.event !== 'authority-restored'
    || !Number.isFinite(Date.parse(releaseReceipt.releasedAt))) throw failure;
  const resolved = await BenchmarkAuthorityReconciliation.findOne({ ...identity, state: 'resolved' }).lean();
  if (!resolved?.releaseReceipt || !isDeepStrictEqual(releaseProof(resolved.releaseReceipt), releaseProof(releaseReceipt))) {
    throw failure;
  }
  return resolved;
}

module.exports = { prepareWorkloadAuthority, verifyWorkloadAuthority, resolveWorkloadAuthority };
