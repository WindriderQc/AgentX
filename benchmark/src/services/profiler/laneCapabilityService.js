'use strict';

/**
 * Reads lane capability profiles (#832). A lane is one model on one host, as
 * pinned there or named by the task routing table (the coverage scope). Each
 * lane's profile is built only from evidence for its exact installed artifact
 * and runtime; nothing here starts a model or a measurement.
 */

const { createHash } = require('node:crypto');
const { buildLaneCapability } = require('./laneCapability');
const { resolveScope } = require('../measurementCoverage/coverageScope');
const { resolveArtifactIdentity } = require('./artifactIdentityService');
const contextProfiles = require('../modelContextProfileService');
const performanceProfiles = require('./modelPerformanceProfileService');
const { getConfiguredHosts, normalizeHostUrl } = require('../../helpers/ollamaHostConfig');
const { normalizeModelTag } = require('../../../../shared/modelNames');
const { planNight, machineOf } = require('./laneCampaignPlan');

const CONCURRENCY = 4;
// A Full profile with quality and agent workload probes on a 27B Q8 model.
const FULL_PROFILE_MINUTES = 180;

function defaults(deps = {}) {
  return {
    scope: deps.scope || resolveScope,
    hosts: deps.hosts || getConfiguredHosts,
    identity: deps.identity || ((model, hostId, hostUrl) =>
      resolveArtifactIdentity(model, hostId, hostUrl, { requireRegistry: false, refresh: false })),
    contextProfile: deps.contextProfile || contextProfiles.findContextProfile,
    performanceProfile: deps.performanceProfile || performanceProfiles.getActiveProfile,
    submit: deps.submit || ((request) => require('../../clients/coreHeavyQueue').submitHeavyWork(request)),
    reserve: deps.reserve || ((id, { start, ...body }) =>
      require('../../clients/coreHeavyQueue').placeHeavyWork(id, { ...body, when: 'at', at: start })),
    queue: deps.queue || (hosts => require('../../clients/coreHeavyQueue').listHeavyWork(hosts)),
    now: deps.now || (() => new Date())
  };
}

function hostIdFor(hosts, hostUrl) {
  const normalized = normalizeHostUrl(hostUrl);
  return hosts.find(host => normalizeHostUrl(host.url) === normalized)?.id || null;
}

/** Other configured Profiler endpoints on the same machine (a GPU and a CPU-only service). */
function siblingEndpointsFor(hosts, hostUrl) {
  const own = normalizeHostUrl(hostUrl);
  return [...new Set(hosts.map(host => normalizeHostUrl(host.url))
    .filter(url => url && url !== own && machineOf(url) === machineOf(own)))].sort();
}

/**
 * Capability of one model on one host. `artifact` may be supplied by a caller
 * that already holds the exact identity (Core's routing snapshot); otherwise
 * it is resolved from the host without requiring the model to be resident.
 */
async function capabilityFor({ model, hostUrl, artifact = null, pinContext = null }, deps = {}) {
  const d = defaults(deps);
  const host = normalizeHostUrl(hostUrl);
  const hostId = hostIdFor(d.hosts(), host);
  let identity = artifact?.digest && artifact?.runtimeFingerprint ? artifact : null;
  if (!identity && hostId) {
    identity = await d.identity(model, hostId, host).catch(() => null);
  }
  const [contextProfile, performanceProfile] = await Promise.all([
    identity ? d.contextProfile(model, host, { digest: identity.digest, runtimeFingerprint: identity.runtimeFingerprint }).catch(() => null) : null,
    hostId ? d.performanceProfile(model, hostId).catch(() => null) : null
  ]);
  const capability = buildLaneCapability({
    model, hostUrl: host, hostId,
    artifact: identity ? { digest: identity.digest, runtimeFingerprint: identity.runtimeFingerprint, runtime: identity.runtime || null } : null,
    contextProfile, performanceProfile, now: d.now()
  });
  if (pinContext > 0 && hostId) capability.pinnedFit = await (deps.fit || require('./pinnedContextFitService').latest)({
    model, hostId, pinContext, artifact: identity
  }).catch(() => ({ status: 'unknown', state: 'unknown', reason: 'Fit receipt unavailable', revalidationRequired: true }));
  return capability;
}

async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const OPEN_STATES = ['requested', 'reserved', 'dispatching', 'running', 'uncertain'];
const RECENT_MS = 7 * 24 * 3600000;

/**
 * The lane's latest measurement request in Core's queue: an open one first,
 * else one that finished in the last week. Null when there is none or the
 * queue cannot be read; the card then simply shows no request.
 */
function measurementFor(capability, jobs, now) {
  const model = normalizeModelTag(capability.model);
  const own = (jobs || []).filter(job => job.source?.ref === 'profiler-lane-capability-card'
    && job.executor?.hostId === capability.hostId && normalizeModelTag(job.executor?.modelNames?.[0] || '') === model);
  const latest = list => list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  const job = latest(own.filter(item => OPEN_STATES.includes(item.state)))
    || latest(own.filter(item => now - Date.parse(item.finishedAt || item.updatedAt) < RECENT_MS));
  if (!job) return null;
  return { id: job.id, state: job.state, start: job.reservation?.start || null, end: job.reservation?.end || null,
    autoStart: job.reservation?.autoStart === true, notBefore: job.notBefore, startBefore: job.startBefore,
    reason: job.reason || null, finishedAt: job.finishedAt || null };
}

/** Every pinned or routed lane with its capability profile and measurement request. */
async function listLaneCapabilities(deps = {}) {
  const d = defaults(deps);
  const [cells, queue] = await Promise.all([d.scope(), d.queue().catch(() => null)]);
  const now = d.now();
  const lanes = await mapLimited(cells, CONCURRENCY, async cell => {
    const capability = await capabilityFor({ model: cell.model, hostUrl: cell.hostUrl,
      pinContext: cell.pinned ? cell.pinContext : null }, deps);
    return {
      hostName: cell.hostName,
      residency: cell.residency,
      pinned: cell.pinned === true,
      pinContext: Number(cell.pinContext) > 0 ? Number(cell.pinContext) : null,
      pinIndex: Number.isInteger(cell.pinIndex) ? cell.pinIndex : null,
      pinnedFit: capability.pinnedFit || null,
      tasks: Array.isArray(cell.tasks) ? cell.tasks : [],
      capability,
      measurement: queue && capability.hostId ? measurementFor(capability, queue.jobs, now.getTime()) : null
    };
  });
  return { generatedAt: now.toISOString(), queueRead: Boolean(queue), lanes };
}

class LaneMeasureError extends Error {
  constructor(message) { super(message); this.statusCode = 400; }
}

function instant(value, label) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) throw new LaneMeasureError(`${label} must be a valid time`);
  return date;
}

function coreMessage(error) {
  try { return JSON.parse(error.body).message || error.message; } catch { return error.message; }
}

/**
 * The request covers the machine's sibling endpoints too: a Full profile
 * already holds the whole machine's slot, and the concurrency probe pairs the
 * lane with the models resident there only when the reservation covers them.
 */
function laneRequest(lane, hostId, start, end, siblings = []) {
  const name = normalizeModelTag(lane.model);
  const day = start.toISOString().slice(0, 10);
  const slug = `${hostId}:${name}`.replace(/[^a-zA-Z0-9:._-]/g, '-').slice(0, 110);
  return {
    key: `lane-capability:${slug}:${day}`,
    title: `Full profile of ${name} on ${lane.hostName || hostId} (lane capability)`,
    kind: 'profiler',
    hosts: [normalizeHostUrl(lane.hostUrl), ...siblings],
    estimatedMinutes: FULL_PROFILE_MINUTES,
    notBefore: start.toISOString(),
    startBefore: end.toISOString(),
    source: { type: 'operator', ref: 'profiler-lane-capability-card' },
    // A recent standard profile must not skip the Full measurement.
    executor: { hostId, depth: 'full', skipRecentDays: 0, modelNames: [name] }
  };
}

function checkWindow(notBefore, startBefore, now) {
  const start = instant(notBefore, 'notBefore');
  const end = instant(startBefore, 'startBefore');
  const hours = (end - start) / 3600000;
  if (start <= now || start - now > 48 * 3600000) throw new LaneMeasureError('notBefore must be within the next 48 hours');
  if (hours < 1 || hours > 12) throw new LaneMeasureError('The window must last between 1 and 12 hours');
  return { start, end };
}

/** Lanes that would be measured, each resolved to its Profiler host. */
async function campaignTargets({ all = false } = {}, deps = {}) {
  // Read the queue once, after resolving the exact candidate endpoints.
  const { lanes } = await listLaneCapabilities({ ...deps, queue: async () => null });
  const targets = lanes.filter(lane => lane.capability?.hostId && (all === true || lane.capability.remeasure?.needed === true))
    .map(lane => ({ model: lane.capability.model, hostUrl: lane.capability.hostUrl, hostId: lane.capability.hostId,
      hostName: lane.hostName, artifact: lane.capability.artifact }));
  return { targets, skipped: lanes.length - targets.length };
}

/**
 * Slots for these lanes tonight: one machine at a time, machines in
 * parallel, after work already planned there. Reads only.
 */
async function planLaneSlots(targets, { notBefore, startBefore }, deps = {}) {
  const d = defaults(deps);
  const now = d.now();
  const { start, end } = checkWindow(notBefore, startBefore, now);
  const hosts = d.hosts();
  const requests = targets.map(target => laneRequest(target, target.hostId, start, end,
    siblingEndpointsFor(hosts, target.hostUrl)));
  const queue = await d.queue(requests.flatMap(request => request.hosts)).catch(() => null);
  const queueRead = Array.isArray(queue?.jobs) && !queue.migrationRequired && queue.available !== false;
  const jobs = queueRead ? queue.jobs : [];
  const existing = [], pending = [];
  for (const [index, target] of targets.entries()) {
    const request = requests[index];
    const prior = jobs.find(job => job.key === request.key);
    const job = prior ? { id: prior.id, state: prior.state, revision: prior.revision } : null;
    // A response may have been lost. Keep the recorded slot and start mode
    // visible, and leave it in the occupied intervals for all other lanes.
    if (prior && prior.state !== 'requested') {
      existing.push({ ...target, key: request.key, job, start: prior.reservation?.start || null,
        end: prior.reservation?.end || null, autoStart: prior.reservation?.autoStart === true });
      continue;
    }
    const resourceIds = [...new Set(request.hosts.flatMap(host => queue?.placementResources?.[host] || []))].sort();
    pending.push({ ...target, request, hosts: request.hosts, resourceIds, job });
  }
  const plan = planNight(pending, { notBefore, startBefore, minutes: FULL_PROFILE_MINUTES, jobs, now: now.getTime() });
  return { ...plan, queueRead, fits: queueRead && plan.fits, existing };
}

// Authorization covers the immutable intent, installed artifact, endpoints,
// physical aliases, window and times. Ignore presentation and unrelated jobs.
function fingerprint(plan, all) {
  const slots = plan.slots.map(slot => [slot.request, slot.artifact, slot.resourceIds, slot.job,
    slot.start, slot.end, slot.fits, slot.blockedBy?.map(job => [job.id, job.state])]);
  return createHash('sha256').update(JSON.stringify([all, plan.windowStart, plan.windowEnd, slots, plan.existing])).digest('hex');
}

/** Issue only the requests in the checked snapshot. Never calculate a second
 * set of slots between confirmation and the first write. */
async function recordAndPlan(plan, autoStart, deps) {
  const d = defaults(deps);
  const results = [];
  for (const slot of plan.slots) {
    const row = { model: slot.model, hostId: slot.hostId, hostName: slot.hostName, machine: slot.machine,
      start: slot.start, end: slot.end, fits: slot.fits, key: slot.request.key };
    if (slot.blockedBy?.length || !plan.queueRead) {
      results.push({ ...row, error: plan.queueRead ? 'Waiting for native release' : 'Queue unavailable' });
      continue;
    }
    let job;
    try {
      job = await d.submit(slot.request);
      if (!job) throw new Error('Core returned no request');
    } catch {
      results.push({ ...row, unconfirmed: true, error: 'Request unconfirmed. Check the queue before retrying.' });
      continue;
    }
    row.job = { id: job.id, state: job.state, revision: job.revision };
    if (job.state !== 'requested' || (slot.job && (slot.job.id !== job.id || slot.job.revision !== job.revision))) {
      row.planned = false; row.unconfirmed = true; row.note = 'Request changed. Check the queue before planning again.';
    } else if (!slot.fits) {
      row.planned = false; row.note = 'Does not fit before the window closes. Plan it in Automations → Calendar.';
    } else {
      try {
        const booked = await d.reserve(job.id, { expectedRevision: job.revision, start: slot.start, priority: 5, autoStart });
        row.job = { id: booked.id, state: booked.state, revision: booked.revision };
        row.planned = true; row.autoStart = autoStart;
      } catch (error) {
        row.planned = false;
        row.note = error.status === 409 ? `Recorded but not planned: ${coreMessage(error)}` : 'Slot unconfirmed. Check the queue before retrying.';
        row.unconfirmed = error.status !== 409;
      }
    }
    results.push(row);
  }
  return results;
}

/**
 * Record a Full-profile request for one current lane in Core's heavy-work
 * queue and plan it in its night window. The browser supplies the window in
 * its own time zone. Without `autoStart` nothing starts on its own.
 */
async function requestLaneMeasurement({ model, hostUrl, notBefore, startBefore, autoStart = false } = {}, deps = {}) {
  const d = defaults(deps);
  const name = normalizeModelTag(model);
  const host = normalizeHostUrl(hostUrl);
  if (!name || !host) throw new LaneMeasureError('model and hostUrl are required');
  checkWindow(notBefore, startBefore, d.now());
  const lanes = await d.scope();
  const lane = lanes.find(cell => normalizeHostUrl(cell.hostUrl) === host && normalizeModelTag(cell.model) === name);
  if (!lane) throw new LaneMeasureError('Only a pinned or routed lane can be measured from this card');
  const hostId = hostIdFor(d.hosts(), host);
  if (!hostId) throw new LaneMeasureError('The lane host is not configured in the Profiler');
  const target = { model: name, hostUrl: host, hostId, hostName: lane.hostName || hostId };
  const plan = await planLaneSlots([target], { notBefore, startBefore }, deps);
  const prior = plan.existing[0];
  const row = prior ? { ...prior, planned: prior.job.state === 'reserved', note: `Already ${prior.job.state}.` }
    : (await recordAndPlan(plan, autoStart === true, deps))[0];
  if (row.error) throw Object.assign(new Error(row.error), { statusCode: plan.queueRead && !row.unconfirmed ? 409 : 502 });
  const request = laneRequest(target, hostId, new Date(notBefore), new Date(startBefore), siblingEndpointsFor(d.hosts(), host));
  return { request, job: row.job, slot: row };
}

/** Preview of the night campaign: which lanes, when, and whether it fits. */
async function previewLaneCampaign({ notBefore, startBefore, all = false } = {}, deps = {}) {
  checkWindow(notBefore, startBefore, defaults(deps).now());
  const { targets, skipped } = await campaignTargets({ all }, deps);
  const plan = await planLaneSlots(targets, { notBefore, startBefore }, deps);
  return { ...plan, skipped, planFingerprint: plan.queueRead ? fingerprint(plan, all === true) : null };
}

/**
 * Night campaign: one Full-profile request per current lane with a
 * re-measurement proposal (or every lane with `all`). Each keeps its own
 * stable key, so pressing again returns Core's existing request.
 */
async function requestLaneCampaign({ notBefore, startBefore, all = false, autoStart = false, planFingerprint } = {}, deps = {}) {
  const d = defaults(deps);
  const plan = await previewLaneCampaign({ notBefore, startBefore, all }, deps);
  if (!plan.queueRead || plan.planFingerprint !== planFingerprint) {
    throw Object.assign(new Error(plan.queueRead ? 'Review the updated campaign before confirming.' : 'Queue unavailable. Refresh the preview.'),
      { code: 'LANE_CAMPAIGN_PLAN_CHANGED', statusCode: 409, plan });
  }
  const { skipped, existing } = plan;
  const results = await recordAndPlan(plan, autoStart === true, deps);
  return { requested: results.filter(row => !row.error).length, planned: results.filter(row => row.planned).length,
    autoStart: autoStart === true, skipped, existing, fits: plan.fits, machines: plan.machines, results, at: d.now().toISOString() };
}

module.exports = { siblingEndpointsFor, capabilityFor, listLaneCapabilities, requestLaneMeasurement, requestLaneCampaign, previewLaneCampaign, LaneMeasureError };
