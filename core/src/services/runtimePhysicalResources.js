'use strict';

const crypto = require('node:crypto');
const { endpointGroups } = require('./endpointGroups');
const { describeFailure } = require('../../../shared/failureDiagnostics');

// This is an instance inventory, not GPU discovery or release evidence. A
// consumer can name several devices; CPU-only endpoints are left unmapped.
function resourceTopology(raw = process.env.AGENTX_RUNTIME_RESOURCES_JSON) {
  if (raw === undefined || raw === '') return { hash: null, resources: [] };
  try {
    const resources = endpointGroups(raw);
    return { hash: resources.length
      ? crypto.createHash('sha256').update(JSON.stringify(resources)).digest('hex') : null, resources };
  } catch {
    // Do not echo the private inventory or silently discard an invalid entry.
    throw Object.assign(new Error('Physical runtime resource configuration is invalid'), {
      code: 'runtime_resource_configuration_invalid'
    });
  }
}

function resourcesFor(topology, hosts) {
  return topology.resources.filter(row => row.endpoints.some(host => hosts.includes(host)))
    .map(row => row.id).sort();
}

function topologyGuard(topology) {
  // A configuration change can take effect only after every admission has
  // settled. This predicate and insertion share the singleton Mongo CAS.
  // Old admissions without resource IDs, including UNKNOWN, keep their fence.
  return { $and: [{ $or: [
    { resourceTopologyHash: topology.hash },
    { 'inferences.0': { $exists: false }, 'workloads.0': { $exists: false },
      hostControls: { $not: { $elemMatch: { active: true } } } }
  ] }] };
}

function topologyMatches(state, topology) {
  return (state?.resourceTopologyHash || null) === topology.hash
    || (!(state?.inferences || []).length && !(state?.workloads || []).length
      && !(state?.hostControls || []).some(item => item.active));
}

function resourceFailure(cause) {
  return { acquired: false, reason: cause === 'runtime_resource_configuration_changed'
    ? 'Physical resource mapping changed while runtime admissions remain held'
    : 'Physical runtime resource configuration is invalid',
  failure: { cause, retryable: false, safeToRetry: true, retryAfterMs: null,
    holder: null, diagnostic: describeFailure(cause) } };
}

function overlaps(item, host, resources) {
  return item.host === host || (item.hosts || []).includes(host)
    || (item.resourceIds || []).some(id => resources.includes(id));
}

module.exports = { resourceTopology, resourcesFor, topologyGuard, topologyMatches, resourceFailure, overlaps };
