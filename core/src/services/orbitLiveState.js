'use strict';

const { createHash } = require('node:crypto');
const { LIVE_MS } = require('./ecosystemLiveState');
const { loadComposition } = require('./ecosystemComposition');
const { createCronCalendar } = require('./backupSchedulerState');

const CONTRACT = 'agentx.orbit-live/v1';
const CACHE_MS = 5000;
const SOURCE_MS = 120000;
const MAX_SATELLITES = 64;
const HOST = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Native supervision uses ISO offsets and microseconds. Reject ambiguous local
// times and calendar overflows before converting to the scene's UTC timestamps.
function instant(value) {
  const parts = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!parts) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(parts[1]).toISOString().slice(0, 10) === parts[1] ? ms : null;
}
const iso = ms => ms === null ? null : new Date(ms).toISOString();

function identity(job) {
  if (typeof job.id !== 'string' || !['operations', 'openclaw', 'core'].includes(job.owner)) return null;
  const prefix = job.owner + ':';
  const key = job.id.startsWith(prefix) ? job.id.slice(prefix.length) : job.id;
  if (/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(key)) return prefix + key;
  // A native cron identity may contain dots or colons, including address-shaped keys.
  if (job.owner !== 'openclaw' || !/^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(key)) return null;
  return prefix + 'ref:' + createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function displayName(job, fallback) {
  const name = typeof job.name === 'string' ? job.name.trim() : '';
  // Only short labels, never payloads, paths, addresses or command lines.
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’_–—-]{0,119}$/u.test(name)
    || /(?:^| )--?\w/.test(name) || /^(?:sh|bash|cmd|powershell|node|python\d*|curl|wget|ssh|sudo|rm|exec|echo|cat|env|ping|scp|rsync|systemctl) /i.test(name)
    || name === job.command) return fallback;
  return name;
}

function placement(job, hosts) {
  if (job.scope === 'fleet') return { scope: 'fleet', hostId: null };
  const explicit = typeof job.hostId === 'string' ? job.hostId.replace(/^eco-node:/, '') : '';
  let hostId = HOST.test(explicit) && (!hosts.length || hosts.some(host => host.id === explicit)) ? explicit : null;
  // OpenClaw's hostLabel can be an agent role. Only the supervisor labels machines.
  if (!explicit && job.owner === 'operations' && typeof job.hostLabel === 'string') {
    const label = job.hostLabel.trim().toLowerCase();
    const matches = hosts.filter(host => host.id === label || host.name.toLowerCase() === label);
    if (matches.length === 1) hostId = matches[0].id;
  }
  return { scope: job.scope === 'host' || hostId ? 'host' : 'fleet', hostId };
}

function cadence(job, generated) {
  const schedule = job.schedule || {};
  let seconds = job.cadenceSeconds;
  if (seconds == null) {
    if (schedule.type === 'weekly') seconds = 604800;
    if (['daily', 'weekdays'].includes(schedule.type)) seconds = 86400;
    if (['interval', 'cron'].includes(schedule.type) && Number.isFinite(schedule.minutes)) seconds = schedule.minutes * 60;
    if (schedule.type === 'cron' && seconds == null && schedule.cron) {
      try {
        seconds = createCronCalendar(schedule.cron, schedule.timezone || 'UTC').normalEveryMs(new Date(generated)) / 1000;
      } catch { return null; }
    }
  }
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

function execution(job, observedAt) {
  const unknown = { observed: false, lastRunAt: null, lastResult: 'unknown' };
  const run = Object.hasOwn(job, 'lastScheduledRun') ? job.lastScheduledRun : job.lastRun;
  if (observedAt === null || job.observed === false || !run || run.metrics?.manualPreview || run.metrics?.simulationOnly
    || (run.jobId && run.jobId !== job.id && run.jobId !== job.nativeId)) return unknown;
  const state = run.state ?? run.result;
  if (state === 'missed') return { ...unknown, lastResult: 'missed' };
  const start = instant(run.startedAt ?? run.at);
  const finish = instant(run.finishedAt);
  if (start === null || start > observedAt
    || (run.finishedAt != null && (finish === null || finish < start || finish > observedAt))) return unknown;
  let lastResult = 'unknown';
  if (['success', 'completed'].includes(state)) lastResult = 'success';
  else if (['failure', 'failed'].includes(state)) lastResult = 'failure';
  // The supervisor marks a dispatch running before the remote host accepts it.
  else if (state !== 'running' || job.owner === 'operations') return unknown;
  return { observed: true, lastRunAt: iso(start), lastResult };
}

function projectOrbits(catalogue, hosts, now) {
  const generated = instant(catalogue?.observedAt);
  if (catalogue?.contract !== 'agentx.automations/v1' || catalogue.available !== true
    || !Array.isArray(catalogue.jobs) || !Array.isArray(catalogue.sources)
    || generated === null || generated > now || generated + LIVE_MS <= now) throw new Error('Invalid orbit source');
  const sources = new Map();
  for (const source of catalogue.sources) {
    const at = instant(source.observedAt);
    if (source.available === true && !source.stale && at !== null && at <= generated && generated - at < SOURCE_MS) {
      sources.set(source.id, at);
    }
  }
  let expires = generated + LIVE_MS;
  const satellites = [];
  const seen = new Set();
  for (const job of catalogue.jobs) {
    if (job?.enabled !== true || job.archived) continue;
    const id = identity(job);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const observedAt = sources.get(job.owner) ?? null;
    if (observedAt !== null) expires = Math.min(expires, observedAt + SOURCE_MS);
    const next = instant(job.nextRunAt);
    satellites.push({
      id, name: displayName(job, id), ...placement(job, hosts), cadenceSeconds: cadence(job, generated),
      ...execution(job, observedAt), nextRunAt: observedAt !== null && next !== null && next >= generated ? iso(next) : null
    });
    if (satellites.length === MAX_SATELLITES) break;
  }
  if (expires <= now) throw new Error('Expired orbit observation');
  return { contract: CONTRACT, generatedAt: iso(generated), expiresAt: iso(expires), satellites };
}

function createOrbitLiveState({ readCatalogue, composition = loadComposition, now = Date.now }) {
  let sequence = 0;
  let latest = null;
  return async function read() {
    const started = now();
    if (latest && started >= latest.generated && started < latest.until) return latest.value;
    const request = ++sequence;
    const catalogue = await readCatalogue();
    const hosts = composition()?.data.nodes.filter(node => node.kind === 'host') || [];
    const value = projectOrbits(catalogue, hosts, now());
    const at = now();
    const expires = Date.parse(value.expiresAt);
    const generated = Date.parse(value.generatedAt);
    if (at >= expires || at - started >= LIVE_MS) throw new Error('Expired orbit observation');
    if (latest && (request < latest.request || generated < latest.generated)) {
      throw new Error('Out-of-order orbit observation');
    }
    latest = { request, generated, until: Math.min(at + CACHE_MS, expires), value };
    return value;
  };
}

module.exports = { createOrbitLiveState, projectOrbits };
