'use strict';

const { overlaps } = require('./runtimePhysicalResources');
const { fencesHost } = require('./runtimeDeployGate');
const { hostUrlKey } = require('../../../shared/ollamaHostConfig');
const { describeFailure } = require('../../../shared/failureDiagnostics');
const { pausedControl } = require('./hostControlFence');
const { rememberConflict } = require('./routing/familyPrimaryPreference');

function clean(value, max = 160) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, max) : null;
}

function canonicalHost(value) {
  const raw = clean(value, 500);
  return raw ? hostUrlKey(raw) : null;
}

function since(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

// Who holds the host, in words a consumer may show its user: labels and start
// time only, never admission ids, generations or request ids.
function holderOf(type, item) {
  if (!item) return null;
  return {
    type,
    kind: clean(item.kind || item.purpose, 80),
    principal: clean(item.principal, 80),
    model: type === 'inference' ? clean(item.model, 120) : null,
    since: since(item.acquiredAt)
  };
}

// Explain the state observed after a failed atomic acquisition. This is a
// diagnosis, never permission to release or replace another owner's reservation.
function inferenceConflict(state, request, now) {
  const failure = (cause, retryable = false, holder = null) => ({ cause, retryable, safeToRetry: true,
    retryAfterMs: retryable ? 2000 : null, holder, diagnostic: describeFailure(cause) });
  if (!request.workloadAdmissionId && pausedControl(state?.hostControls, [request.host], request.resourceIds)) {
    return failure('host_control_paused', false, { type: 'operator', kind: 'manual-use' });
  }
  if (state?.maintenance && fencesHost(state.maintenance, request.host, request.resourceIds || [])) {
    const unknown = state.maintenance.state === 'UNKNOWN';
    // A topology switch (#360) drains its host group: say so, not "maintenance".
    const cause = unknown ? 'maintenance_recovery_required'
      : state.maintenance.purpose === 'topology-switch' ? 'topology_switch_in_progress' : 'maintenance_active';
    return failure(cause, !unknown, holderOf('maintenance', state.maintenance));
  }
  const inferences = (state?.inferences || []).filter(item => overlaps(item, request.host, request.resourceIds || []));
  if (inferences.some(item => item.state !== 'ACTIVE' || new Date(item.expiresAt) <= now)) {
    return failure('inference_recovery_required');
  }
  if (request.workloadAdmissionId && !(state?.workloads || []).some(item =>
    item.admissionId === request.workloadAdmissionId && item.generation === request.workloadGeneration
    && item.principal === request.principal && item.hosts.includes(request.host)
    && new Date(item.expiresAt) > now)) return failure('workload_proof_invalid');
  const workloads = (state?.workloads || []).filter(item => overlaps(item, request.host, request.resourceIds || []));
  if (workloads.some(item => item.recoveryState === 'UNKNOWN' || new Date(item.expiresAt) <= now)) {
    return failure('workload_recovery_required');
  }
  // A workload that yielded to a household turn (#62) no longer reserves the
  // host for shared inference, but refuses its own proof-bound inference.
  if (request.workloadAdmissionId) {
    const yielded = workloads.find(item => item.yieldedAt);
    if (yielded) return failure('workload_yielded', true, holderOf('workload', yielded));
  } else {
    const sharedHere = item => request.mode !== 'exclusive' && (item.sharedHosts || []).includes(request.host);
    const reserving = workloads.find(item => (!item.yieldedAt || !item.hosts.includes(request.host)) && !sharedHere(item));
    if (reserving) return failure('workload_reserved', true, holderOf('workload', reserving));
  }
  const exclusive = inferences.find(item => item.mode === 'exclusive');
  if (exclusive || (request.mode === 'exclusive' && inferences.length)) {
    const item = exclusive || inferences[0];
    const conflict = failure('inference_active', true, holderOf('inference', item));
    return request.mode === 'exclusive' ? rememberConflict(conflict, item, now.getTime()) : conflict;
  }
  // Another endpoint on the same device, or the same model under another residency.
  const resident = inferences.find(item => canonicalHost(item.host) !== request.host
    || (item.residencyKey !== request.residencyKey && (!item.modelKey || item.modelKey === request.modelKey)));
  if (resident) return failure('inference_residency_active', true, holderOf('inference', resident));
  // The ordinary exclusive filter still fences the exact host after a yield,
  // even on sharedHosts. Preserve the refusal and retry policy: reporting
  // workload_reserved here would request another yield and wait for it.
  if (request.mode === 'exclusive' && !request.workloadAdmissionId) {
    const yielded = workloads.find(item => item.hosts.includes(request.host)
      && item.yieldedAt && new Date(item.yieldedAt) <= now && new Date(item.expiresAt) > now
      && !item.recoveryOwnerId && ['PREPARED', 'MUTATING'].includes(item.recoveryState));
    if (yielded) return failure('admission_conflict_unclassified', false, {
      ...holderOf('workload', yielded), yielded: true
    });
  }
  return failure('admission_conflict_unclassified');
}

module.exports = { inferenceConflict };
