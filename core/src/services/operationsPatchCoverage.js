'use strict';

const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const boolean = value => typeof value === 'boolean' ? value : null;
function date(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
function receipt(row) {
  if (!row || !requestId.test(row.requestId) || row.state !== 'completed' || !date(row.finishedAt)) return null;
  return {requestId: row.requestId, observedAt: date(row.finishedAt)};
}

function projectPatchHosts(input) {
  if (!Array.isArray(input) || input.length > 1000) return null;
  return input.map(row => {
    if (!row || typeof row.id !== 'string' || !row.id.length || row.id.length > 100 ||
        typeof row.label !== 'string' || row.label.length > 100) return null;
    const obs = receipt(row.observation);
    const metrics = row.observation?.metrics || {};
    const marker = count(metrics.indexUpdatedAtSeconds);
    const timestamp = marker !== null && marker <= 253402300799 ? new Date(marker * 1000).toISOString() : null;
    const plan = receipt(row.plan);
    const planned = row.plan?.metrics;
    const hours = row.maxAgeHours;
    return {id: row.id, label: row.label, monitored: row.monitored === true, unavailableAt: date(row.unavailableAt), maxAgeHours: Number.isSafeInteger(hours) && hours > 0 && hours <= 8760 ? hours : null,
      observation: obs && {...obs, indexUpdatedAt: timestamp, pendingPackages: count(metrics.pendingPackages),
        heldPackages: count(metrics.heldPackages), confirmedUpgrades: count(metrics.confirmedUpgrades),
        logTailOnly: boolean(metrics.logTailOnly), rebootMarker: boolean(metrics.rebootMarker)},
      plan: plan && planned?.simulationOnly === true && planned.verified === true
        ? {...plan, excludedPackages: count(planned.excludedPackages), indexesFresh: boolean(planned.indexesFresh),
            indexValidUntilSeconds: count(planned.indexValidUntilSeconds)} : null};
  }).filter(Boolean);
}

// The read time belongs to Core. The native observation and index have separate clocks.
function patchCoverage(hosts, available, now) {
  if (!Array.isArray(hosts)) return null;
  const rows = hosts.map(host => {
    const observation = host.observation;
    function fresh(value) {
      const age = now - Date.parse(value);
      return host.maxAgeHours !== null && age >= 0 && age <= host.maxAgeHours * 3600000;
    }
    let state = 'unknown';
    if (available && observation && fresh(observation.observedAt) &&
        (!host.unavailableAt || Date.parse(host.unavailableAt) < Date.parse(observation.observedAt)) &&
        Date.parse(observation.indexUpdatedAt) <= Date.parse(observation.observedAt) && fresh(observation.indexUpdatedAt) &&
        observation.pendingPackages !== null) {
      state = observation.pendingPackages > 0 ? 'pending' : 'current';
    }
    return {...host, state, planCurrent: !!(available && host.plan?.indexesFresh === true && host.plan.indexValidUntilSeconds !== null &&
      now <= host.plan.indexValidUntilSeconds * 1000 && fresh(host.plan.observedAt) &&
      (!host.unavailableAt || Date.parse(host.unavailableAt) < Date.parse(host.plan.observedAt)))};
  });
  return {available, total: rows.length, known: rows.filter(row => row.state !== 'unknown').length, rows};
}

function patchIssues(coverage) {
  const issues = [];
  for (const row of coverage?.rows || []) {
    if (!row.monitored) continue;
    let reason;
    if (row.state === 'unknown') reason = 'Le dernier relevé ou la fraîcheur de l’index APT est à vérifier.';
    else if (row.state === 'pending') reason = `${row.observation.pendingPackages} mise(s) à niveau disponible(s) dans le dernier index APT.`;
    else if (row.observation?.rebootMarker === true) reason = 'Le marqueur de redémarrage est présent.';
    if (reason) issues.push({code: 'linux_patch_' + row.state, hostKey: row.id, severity: 'attention', message: `${row.label} · ${reason}`});
  }
  return issues;
}
module.exports = {projectPatchHosts, patchCoverage, patchIssues};
