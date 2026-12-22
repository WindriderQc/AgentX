'use strict';

const { LIVE_MS } = require('./ecosystemLiveState');
const { instant, iso, sourceTime, SOURCE_MS } = require('./automationObservation');

const CONTRACT = 'agentx.orbit-live/v1';
const CACHE_MS = 5000;
const MAX_SATELLITES = 64;
const HOST = /^[a-z0-9][a-z0-9-]{0,63}$/;

function identity(job) {
  if (typeof job.id !== 'string' || !['operations', 'core'].includes(job.owner)) return null;
  const prefix = job.owner + ':';
  const key = job.id.startsWith(prefix) ? job.id.slice(prefix.length) : job.id;
  return /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(key) ? prefix + key : null;
}

function displayName(job, fallback) {
  const name = typeof job.name === 'string' ? job.name.trim() : '';
  // Only short labels, never payloads, paths, addresses or command lines.
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’_–—-]{0,119}$/u.test(name)
    || /(?:^| )--?\w/.test(name) || /^(?:sh|bash|cmd|powershell|node|python\d*|curl|wget|ssh|sudo|rm|exec|echo|cat|env|ping|scp|rsync|systemctl) /i.test(name)
    || name === job.command) return fallback;
  return name;
}

// Only the catalogue interprets native schedules and receipts. Recheck dates
// at the scene boundary so a stale or malformed observation cannot light up.
function satellite(job, id, at, generated) {
  const scope = job.scope === 'host' ? 'host' : 'fleet';
  const start = instant(job.lastRun?.startedAt);
  const next = instant(job.nextRunAt);
  const result = job.lastRun?.result;
  const observed = at !== null && job.observed === true && start !== null && start <= at
    && ['success', 'failure', 'unknown'].includes(result);
  return {
    id, name: displayName(job, id), scope,
    hostId: scope === 'host' && typeof job.hostId === 'string' && HOST.test(job.hostId) ? job.hostId : null,
    cadenceSeconds: Number.isSafeInteger(job.cadenceSeconds) && job.cadenceSeconds > 0 ? job.cadenceSeconds : null,
    observed, lastRunAt: observed ? iso(start) : null,
    lastResult: observed ? result : at !== null && ['missed', 'fenced'].includes(result) ? result : 'unknown',
    nextRunAt: at !== null && next !== null && next >= generated ? iso(next) : null
  };
}

function projectOrbits(catalogue, now) {
  const generated = instant(catalogue?.observedAt);
  if (catalogue?.contract !== 'agentx.automations/v1' || catalogue.available !== true
    || !Array.isArray(catalogue.jobs) || !Array.isArray(catalogue.sources)
    || generated === null || generated > now || generated + LIVE_MS <= now) throw new Error('Invalid orbit source');
  const sources = new Map();
  for (const source of catalogue.sources) {
    const at = sourceTime(source, generated);
    if (at !== null) sources.set(source.id, at);
  }
  let expires = generated + LIVE_MS;
  const satellites = [];
  const seen = new Set();
  for (const job of catalogue.jobs) {
    if (job?.enabled !== true || job.archived) continue;
    const id = identity(job);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const observedAt = job.stale ? null : sources.get(job.owner) ?? null;
    if (observedAt !== null) expires = Math.min(expires, observedAt + SOURCE_MS);
    satellites.push(satellite(job, id, observedAt, generated));
    if (satellites.length === MAX_SATELLITES) break;
  }
  if (expires <= now) throw new Error('Expired orbit observation');
  return { contract: CONTRACT, generatedAt: iso(generated), expiresAt: iso(expires), satellites };
}

function createOrbitLiveState({ readCatalogue, now = Date.now }) {
  let sequence = 0;
  let latest = null;
  return async function read() {
    const started = now();
    if (latest && started >= latest.generated && started < latest.until) return latest.value;
    const request = ++sequence;
    const catalogue = await readCatalogue();
    const value = projectOrbits(catalogue, now());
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
