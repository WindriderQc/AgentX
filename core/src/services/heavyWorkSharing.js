'use strict';

// The host policy belongs to the operator, never to the request. Without a
// valid policy, unclassified ports do not establish independent resources.
const fs = require('node:fs/promises');
const path = require('node:path');
const { machineOf, sharesMachine, BUSY_STATES } = require('../../../shared/heavyWorkPlacement');
const { resourcesFor } = require('./runtimePhysicalResources');
const { digest } = require('./heavyWorkQueueContract');
const capacity = require('./heavyWorkMachineCapacity');

const POLICY = '/instance/config/heavy-work-sharing.json';
const GPU_KINDS = ['profiler', 'benchmark', 'image', 'embedding-reindex'];
const DEVICE_SCOPE = 'physical-device/v1';
const CLOSED = { permits: () => false, governs: () => false };
const LOCAL_SCOPE = 'local-pair/v1:';
const isLocalBooking = job => job.reservation?.sharing?.startsWith(LOCAL_SCOPE);
const oneHost = job => job.hosts?.length === 1 && !job.withinWindow;
const knownDevice = (job, topology) => {
  if (!oneHost(job) || !job.executor || !GPU_KINDS.includes(job.kind)) return false;
  const ids = resourcesFor(topology, job.hosts);
  return ids.length === 1 && job.resourceIds?.length === 1 && ids[0] === job.resourceIds[0];
};

function validRule(rule) {
  if (!rule || typeof rule !== 'object') return false;
  const fields = ['host', 'keyPrefix', 'issueUrl', 'receiptRoot', 'receiptName', 'sourceRef'];
  if (!fields.every(k => typeof rule[k] === 'string' && rule[k].trim())) return false;
  const url = new URL(rule.host);
  return ['http:', 'https:'].includes(url.protocol) && url.origin === rule.host
    && path.isAbsolute(rule.receiptRoot) && path.normalize(rule.receiptRoot) === rule.receiptRoot
    && rule.receiptRoot !== '/' && /^[a-zA-Z0-9_.-]+$/.test(rule.receiptName)
    && typeof rule.receiptPrefix === 'string' && /^[a-zA-Z0-9_-]*$/.test(rule.receiptPrefix)
    && ['uuid', 'hex32'].includes(rule.suffix) && Number.isInteger(rule.maxMinutes)
    && rule.maxMinutes > 0 && rule.maxMinutes <= 1440;
}

async function localPolicy() {
  try {
    const raw = await fs.readFile(POLICY, 'utf8');
    if (raw.length > 16384) return null;
    const policy = JSON.parse(raw);
    const { primary, secondary } = policy;
    if (policy.version !== 1 || !capacity.validLimits(policy.limits) || !validRule(primary) || !validRule(secondary)
      || !primary.taskId || primary.host === secondary.host
      || machineOf(primary.host) !== machineOf(secondary.host) || secondary.maxMinutes > 30) return null;
    return policy;
  } catch { return null; }
}

function matches(job, rule) {
  if (!oneHost(job) || job.hosts[0] !== rule.host || job.resourceIds?.length !== 0
    || job.kind !== 'diagnostic' || job.executor?.mode !== 'operator' || job.source?.type !== 'coding'
    || job.source.issueUrl !== rule.issueUrl || job.source.ref !== rule.sourceRef
    || (rule.taskId && job.source.taskId !== rule.taskId)
    || !Number.isInteger(job.estimatedMinutes) || job.estimatedMinutes < 1 || job.estimatedMinutes > rule.maxMinutes
    || !job.key?.startsWith(rule.keyPrefix)) return false;
  const suffix = job.key.slice(rule.keyPrefix.length);
  const pattern = rule.suffix === 'uuid' ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/ : /^[a-f0-9]{32}$/;
  const receipt = job.executor.receiptRef;
  return pattern.test(suffix)
    && receipt === path.join(rule.receiptRoot, rule.receiptPrefix + suffix, rule.receiptName);
}

// A legacy automatic booking promised the entire machine. New bookings
// persist their scope so neither a later request nor a policy change can
// silently narrow that promise. Direct reservations keep their device scope.
function compatible(job, scope) {
  return !job.reservation?.when || job.reservation.sharing === scope;
}

async function sharingFor(job, jobs, topology, { beginning = false } = {}) {
  if (!['requested', 'reserved'].includes(job.state)) return CLOSED;
  const now = Date.now();
  const peers = jobs.filter(other => other.id !== job.id && BUSY_STATES.includes(other.state)
    && sharesMachine(job, other) && (other.state !== 'reserved' || (
      Date.parse(other.reservation?.end) > now
      && (!beginning || other.reservation.start < job.reservation.end))));
  if (knownDevice(job, topology)) {
    if (beginning && !compatible(job, DEVICE_SCOPE)) return CLOSED;
    const candidates = peers.filter(other => other.state !== 'uncertain' && compatible(other, DEVICE_SCOPE)
      && knownDevice(other, topology) && other.resourceIds[0] !== job.resourceIds[0]);
    // Admit at most one distinct peer device. Multiple reservations on that
    // same device cannot execute together, even under a concurrent booking.
    const first = candidates.find(p => p.state !== 'reserved')
      || candidates.sort((a, b) => a.reservation.start.localeCompare(b.reservation.start))[0];
    const available = !!first && await capacity.independentDeviceCapacity(machineOf(job.hosts[0]));
    return { ...CLOSED, scope: DEVICE_SCOPE, permits: peer => available && candidates.includes(peer)
      && peer.resourceIds[0] === first.resourceIds[0] };
  }
  const policy = await localPolicy();
  // A missing or replaced policy must not widen a prior direct booking.
  if (!policy || (beginning && isLocalBooking(job) && job.reservation.sharing !== LOCAL_SCOPE + digest(policy))) {
    return { ...CLOSED, governs: other => isLocalBooking(job) || isLocalBooking(other) };
  }
  const scope = LOCAL_SCOPE + digest(policy);
  const primary = matches(job, policy.primary);
  if (!primary && !matches(job, policy.secondary)) {
    // A different key or executor cannot evade the check by using /reserve.
    return { ...CLOSED, governs: peer =>
      (job.hosts.includes(policy.primary.host) && peer.hosts.includes(policy.secondary.host))
      || (job.hosts.includes(policy.secondary.host) && peer.hosts.includes(policy.primary.host)) };
  }
  const peerRule = primary ? policy.secondary : policy.primary;
  // If a direct booking is used after an automatic preview, still check
  // pressure and the actual peer identity at reserve and dispatch.
  const governs = peer => !primary || peer.hosts?.includes(peerRule.host);
  const candidates = peers.filter(peer => matches(peer, peerRule) && peer.state !== 'uncertain'
    && compatible(peer, scope) && (!isLocalBooking(peer) || peer.reservation.sharing === scope)
    && (!beginning || compatible(job, scope)));
  // Primary work has precedence. An already dispatched secondary cannot
  // postpone the primary. Starting the secondary always requires headroom.
  const available = candidates.length && (primary || capacity.localCapacity(policy.limits));
  return { scope, governs, permits: peer => available && candidates.includes(peer) };
}

module.exports = { sharingFor };
