'use strict';

const RuntimeCoordination = require('../../models/RuntimeCoordination');
const { assertBenchmarkHosts } = require('../../../shared/benchmarkProtectedHosts');
const { admitsHosts, blocksHosts } = require('./hostControlFence');
const { resourceTopology, resourcesFor, topologyGuard, topologyMatches, resourceFailure } = require('./runtimePhysicalResources');
const {
  clean, ttlMs, secret, canonicalHost, normalizedHosts, reapExpired
} = require('./runtimeCoordinationState');

function sameWorkloadIntent(existing, { workloadId, kind, batchId, hosts }) {
  const existingHosts = normalizedHosts(existing?.hosts);
  const requestedHosts = normalizedHosts(hosts);
  return existing?.workloadId === workloadId
    && existing?.kind === kind
    && (existing?.batchId || null) === (batchId || null)
    && JSON.stringify(existingHosts) === JSON.stringify(requestedHosts);
}

// Shared hosts must be held hosts and must not share a physical resource with
// an unshared one, whose work they would otherwise disturb.
function effectiveSharedHosts(topology, hosts, sharedHosts) {
  const requested = normalizedHosts(sharedHosts).filter(host => hosts.includes(host));
  const unsharedResources = resourcesFor(topology, hosts.filter(host => !requested.includes(host)));
  return requested.filter(host => !resourcesFor(topology, [host]).some(id => unsharedResources.includes(id)));
}

async function acquireWorkload({ principal, requestId, workloadId, kind, batchId, hosts, sharedHosts, judges, recoveryRequestId, ttl } = {}) {
  principal = clean(principal);
  requestId = clean(requestId);
  workloadId = clean(workloadId);
  kind = clean(kind) || 'benchmark';
  batchId = clean(batchId);
  recoveryRequestId = clean(recoveryRequestId) || (requestId ? `recovery:${requestId}` : null);
  hosts = normalizedHosts(hosts);
  if (!principal || !requestId || !workloadId) {
    return { acquired: false, reason: 'principal, requestId, and workloadId required' };
  }
  let topology;
  try { topology = resourceTopology(); } catch (error) { return resourceFailure(error.code); }
  const resourceIds = resourcesFor(topology, hosts);
  sharedHosts = effectiveSharedHosts(topology, hosts, sharedHosts);
  const unsharedHosts = hosts.filter(host => !sharedHosts.includes(host));
  const unsharedResourceIds = resourcesFor(topology, unsharedHosts);
  await reapExpired();
  const current = await RuntimeCoordination.findById('runtime').lean();
  if (!topologyMatches(current, topology)) return resourceFailure('runtime_resource_configuration_changed');
  const existing = (current?.workloads || []).find(item =>
    item.requestId === requestId && item.principal === principal);
  if (existing) {
    if (!sameWorkloadIntent(existing, { workloadId, kind, batchId, hosts })) {
      return { acquired: false, reason: 'idempotency key already binds a different workload intent' };
    }
    if (existing.recoveryRequired === true
      && new Date(existing.expiresAt).getTime() <= Date.now()) {
      return { acquired: false, recoveryRequired: true, reason: 'expired workload requires fenced recovery adoption' };
    }
    return { acquired: true, ...existing, idempotent: true };
  }
  if (kind === 'benchmark' || kind === 'benchmark-cloud'
    || (['judge', 'judge-recovery', 'tool-capability-qualification'].includes(kind)
      && process.env.AGENTX_BENCHMARK_PROTECTED_MODE?.trim() === 'reserved')) {
    try {
      await assertBenchmarkHosts({
        hosts, sharedHosts, judges,
        conflictsWithReserved: (protectedHosts, reserved) => {
          const requested = resourcesFor(topology, reserved);
          return resourcesFor(topology, protectedHosts).some(id => requested.includes(id));
        },
        loadPins: async () => {
          const preferences = require('./hostPreferenceService');
          return (await preferences.getAll()).map(pref => ({
            hostUrl: pref.hostUrl, pinnedModels: preferences.getPinnedEntries(pref)
          }));
        }
      });
    } catch (error) {
      if (!error.admissionRefused) throw error;
      return { acquired: false, code: error.code, reason: error.message };
    }
  }
  const now = new Date();
  const duration = ttlMs(ttl);
  const recoveryId = secret();
  const recoveryGeneration = secret();
  const admission = {
    admissionId: secret(),
    generation: secret(),
    principal,
    requestId,
    workloadId,
    kind,
    batchId,
    hosts,
    sharedHosts,
    resourceIds,
    acquiredAt: now,
    heartbeatAt: now,
    expiresAt: new Date(now.getTime() + duration),
    recoveryRequired: true,
    recoveryId,
    recoveryGeneration,
    recoveryRequestId,
    recoveryOwnerId: null,
    recoveryArmedAt: now,
    recoveryAdoptedAt: null,
    recoveryHeartbeatAt: null,
    recoveryExpiresAt: null,
    recoveryState: 'PREPARED',
    recoveryVersion: 0,
    recoveryReceipt: null
  };
  const updated = await RuntimeCoordination.findOneAndUpdate(
    {
      _id: 'runtime',
      ...topologyGuard(topology),
      maintenance: null,
      ...admitsHosts(hosts, resourceIds),
      // Workload admission is exclusive for every unshared host. This veto
      // lives in the same CAS as the workload insert so inference/workload
      // acquisition is linearizable in both directions. UNKNOWN inference
      // entries deliberately continue to block. A shared host only waits
      // for an exclusive or UNKNOWN inference.
      ...(hosts.length > 0
        ? { inferences: { $not: { $elemMatch: { $or: [
          ...(unsharedHosts.length ? [{ host: { $in: unsharedHosts } }] : []),
          ...(unsharedResourceIds.length ? [{ resourceIds: { $in: unsharedResourceIds } }] : []),
          ...(sharedHosts.length ? [{ host: { $in: sharedHosts }, $or: [{ mode: 'exclusive' }, { state: 'UNKNOWN' }] }] : [])
        ] } } } }
        : { 'inferences.0': { $exists: false } }),
      workloads: { $not: { $elemMatch: {
        $or: [
          { requestId, principal },
          ...(hosts.length > 0 ? [{ hosts: { $in: hosts } }] : []),
          ...(resourceIds.length ? [{ resourceIds: { $in: resourceIds } }] : [])
        ]
      } } }
    },
    { $push: { workloads: admission }, $set: { resourceTopologyHash: topology.hash } },
    { new: true }
  ).lean();
  if (updated) return { acquired: true, ...admission };
  const raced = await RuntimeCoordination.findById('runtime').lean();
  if (!topologyMatches(raced, topology)) return resourceFailure('runtime_resource_configuration_changed');
  const racedAdmission = (raced?.workloads || []).find(item =>
    item.requestId === requestId && item.principal === principal);
  if (racedAdmission) {
    if (!sameWorkloadIntent(racedAdmission, { workloadId, kind, batchId, hosts })) {
      return { acquired: false, reason: 'idempotency key already binds a different workload intent' };
    }
    if (racedAdmission.recoveryRequired === true
      && new Date(racedAdmission.expiresAt).getTime() <= Date.now()) {
      return { acquired: false, recoveryRequired: true, reason: 'expired workload requires fenced recovery adoption' };
    }
    return { acquired: true, ...racedAdmission, idempotent: true };
  }
  return {
    acquired: false,
    reason: blocksHosts(raced?.hostControls, hosts, resourceIds)
      ? 'AgentX host control is paused; finish direct work and press Play before starting a workload'
      : 'active maintenance lease, inference admission, or conflicting workload blocks workload admission'
  };
}

async function isWorkloadRecoveryRequired({ id, generation, principal } = {}) {
  id = clean(id);
  generation = clean(generation);
  principal = clean(principal);
  if (!id || !generation || !principal) return false;
  const state = await RuntimeCoordination.findOne({
    _id: 'runtime',
    workloads: { $elemMatch: { admissionId: id, generation, principal, recoveryRequired: true } }
  }).lean();
  return Boolean(state);
}

// Observe the original acquisition after a lost response. This never admits a
// replacement or changes a recovery quarantine, including an expired owner.
async function recoverWorkloadAcquisition({ principal, requestId, workloadId, kind, hosts } = {}) {
  principal = clean(principal); requestId = clean(requestId); workloadId = clean(workloadId);
  if (!principal || !requestId || !workloadId) return { recovered: false };
  const current = await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean();
  const original = (current?.workloads || []).find(item => item.principal === principal && item.requestId === requestId);
  const receipt = [...(current?.releaseReceipts || [])].reverse().find(item =>
    item.coordinationKind === 'workload' && item.principal === principal && item.requestId === requestId);
  const observed = original || receipt;
  if (!observed || !sameWorkloadIntent(observed, { workloadId, kind: kind || 'benchmark', hosts, batchId: null }))
    return { recovered: false };
  return { recovered: true, admissionId: observed.admissionId, generation: observed.generation,
    principal, requestId, workloadId, released: !original && receipt?.released === true };
}

async function assertWorkloadAdmission({ id, generation, principal, workloadId, host, requireReserved = false } = {}) {
  id = clean(id);
  generation = clean(generation);
  principal = clean(principal);
  workloadId = clean(workloadId);
  host = canonicalHost(host);
  if (!id || !generation || !principal || !workloadId) {
    return { admitted: false, reason: 'exact workload admission proof required' };
  }
  let topology;
  try { topology = resourceTopology(); } catch (error) { return { admitted: false, reason: resourceFailure(error.code).reason }; }
  await reapExpired();
  const state = await RuntimeCoordination.findOne({
    _id: 'runtime',
    ...topologyGuard(topology),
    workloads: { $elemMatch: {
      admissionId: id,
      generation,
      principal,
      workloadId,
      cancellation: null,
      expiresAt: { $gt: new Date() },
      ...(host ? { hosts: host } : {}),
      ...(host && requireReserved ? { sharedHosts: { $ne: host } } : {})
    } }
  }).lean();
  if (!state) return { admitted: false, reason: 'workload admission proof is absent, expired, or does not cover this host' };
  const owned = state.workloads.find(item => item.admissionId === id && item.generation === generation);
  return {
    admitted: true,
    admissionId: owned.admissionId,
    generation: owned.generation,
    principal: owned.principal,
    workloadId: owned.workloadId,
    kind: owned.kind,
    batchId: owned.batchId,
    hosts: normalizedHosts(owned.hosts),
    expiresAt: owned.expiresAt
  };
}

async function matchesWorkloadHost({ id, generation, host }, criteria) {
  id = clean(id);
  generation = clean(generation);
  host = canonicalHost(host);
  if (!id || !generation || !host) return false;
  const state = await RuntimeCoordination.findOne({
    _id: 'runtime',
    workloads: { $elemMatch: { admissionId: id, generation, ...criteria(host), expiresAt: { $gt: new Date() } } }
  }).select('_id').lean();
  return Boolean(state);
}

function workloadSharesHost(query = {}) {
  return matchesWorkloadHost(query, host => ({ sharedHosts: host }));
}

function profilerReservesHost(query = {}) {
  return matchesWorkloadHost(query, host => ({
    principal: 'benchmark-service', kind: 'profiler', hosts: host, sharedHosts: { $ne: host }
  }));
}

// True when a live workload holds the host, shared or reserved. A Benchmark
// batch that judges on a host it shares relies on the pin being its judge.
async function hostHeldByWorkload(host) {
  host = canonicalHost(host);
  if (!host) return false;
  const state = await RuntimeCoordination.findOne({
    _id: 'runtime',
    workloads: { $elemMatch: { hosts: host, expiresAt: { $gt: new Date() } } }
  }).select('_id').lean();
  return Boolean(state);
}

module.exports = {
  acquireWorkload,
  recoverWorkloadAcquisition,
  isWorkloadRecoveryRequired,
  assertWorkloadAdmission,
  workloadSharesHost,
  profilerReservesHost,
  hostHeldByWorkload
};
