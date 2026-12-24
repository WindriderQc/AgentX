'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// Optional instance annotations only decorate identities returned by Operations.
// They never supply an enabled flag, occurrence, receipt or additional job.
function loadScopes(env) {
  if (!env.AGENTX_INSTANCE_ROOT) return {};
  const file = path.join(env.AGENTX_INSTANCE_ROOT, 'config/automation-scopes.json');
  const invalid = () => new Error('Invalid automation scope metadata');
  let data;
  try {
    if (fs.statSync(file).size > 65536) throw invalid();
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw invalid();
  }
  if (data?.version !== 1 || !Array.isArray(data.fleetOperations) || !Array.isArray(data.declarations)
    || data.fleetOperations.length > 100 || data.declarations.length > 100
    || !data.fleetOperations.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id))) throw invalid();
  const seen = new Set();
  for (const row of data.declarations) {
    if (!row || !['host', 'fleet'].includes(row.scope)
      || ![row.hostLabel, row.nativeId, row.cadence, row.name].every(value => typeof value === 'string' && value.trim() && value.length <= 180)
      || !Number.isSafeInteger(row.cadenceSeconds) || row.cadenceSeconds <= 0) throw invalid();
    const key = declarationKey(row);
    if (seen.has(key)) throw invalid();
    seen.add(key);
  }
  return data;
}

function declarationKey({ hostLabel, nativeId }) {
  return JSON.stringify([hostLabel, nativeId]);
}

function declaredJob(row, scopes) {
  // A native task may contain a path. The underscore separates these stable
  // references from the supervisor's executable job ID namespace.
  const key = declarationKey(row);
  const id = 'declared_' + createHash('sha256').update(key).digest('hex').slice(0, 24);
  const annotation = scopes.declarations?.find(item => declarationKey(item) === key);
  return {
    id, nativeId: row.nativeId, hostLabel: row.hostLabel, owner: 'operations', ownerLabel: 'AgentX',
    name: annotation?.name || 'Horaire externe', scope: annotation?.scope,
    cadence: row.cadence, cadenceSeconds: annotation?.cadence === row.cadence ? annotation.cadenceSeconds : null,
    kind: 'declaration', declared: true, enabled: true, state: 'unknown', archived: false, schedule: {}, source: {}
  };
}

function placement(job, nodes, scopes) {
  if (job.scope === 'fleet' || (job.owner === 'operations' && scopes.fleetOperations?.includes(job.id))) {
    return { scope: 'fleet', hostId: null };
  }
  const explicit = job.owner === 'core' ? nodes.find(node => node.id === 'core')?.host
    : job.hostId?.replace(/^eco-node:/, '');
  const label = job.hostLabel?.trim().toLowerCase();
  const matches = nodes.filter(node => ['host', 'vm', 'edge'].includes(node.kind)
    && (explicit ? node.id === explicit : job.owner === 'operations' && (node.id === label || node.name.toLowerCase() === label)));
  const hostId = matches.length === 1 ? matches[0].id : null;
  return { scope: job.scope === 'host' || hostId ? 'host' : 'fleet', hostId };
}

module.exports = { loadScopes, declaredJob, placement };
