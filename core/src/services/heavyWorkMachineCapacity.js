'use strict';

const fs = require('node:fs');
const telemetry = require('./gpuTelemetryService');

const within = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
const recent = (stamp, now, age) => typeof stamp === 'string' && within(now - Date.parse(stamp), age);

function machine(host) {
  try {
    const origin = new URL(host.ollamaUrl);
    if (['http:', 'https:'].includes(origin.protocol) && !origin.username && !origin.password) return origin.hostname;
  } catch { /* Unidentified collectors cannot establish capacity. */ }
  return null;
}

// The caller has independently established disjoint physical devices.
// Check their shared machine, regardless of which Ollama port Data samples.
async function independentDeviceCapacity(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  try {
    const latest = await telemetry.readLatest();
    if (latest?.ok !== true || !Array.isArray(latest.hosts)) return false;
    const matches = latest.hosts.filter(host => machine(host) === hostname.toLowerCase());
    if (matches.length !== 1) return false;
    const host = matches[0];
    const now = Date.now();
    const age = Math.min(90_000, host.staleAfterMs);
    if (!Number.isFinite(host.staleAfterMs) || age <= 0 || host.freshness !== 'fresh' || host.status !== 'ok'
      || host.lastError || host.consecutiveFailures !== 0 || !within(host.ageMs, age)
      || !recent(host.lastSampleAt, now, age) || !Array.isArray(host.gpus) || !host.gpus.length
      || !host.gpus.every(gpu => within(gpu?.utilizationPct, 100))) return false;
    const s = host.system;
    if (s?.ok !== true || s.error || !recent(s.sampledAt, now, age)) return false;
    return within(s.cpuPct, 100) && s.cpuPct < 60
      && Number.isSafeInteger(s.cores) && s.cores > 0 && Number.isFinite(s.load1) && s.load1 >= 0
      && s.load1 < s.cores * 0.6 && Number.isFinite(s.memoryTotalMiB)
      && within(s.memoryAvailableMiB, s.memoryTotalMiB) && s.memoryAvailableMiB >= 16 * 1024;
  } catch {
    return false;
  }
}

const read = path => fs.readFileSync(path, 'utf8');

function pressureWithin(resource, limit) {
  const lines = read('/proc/pressure/' + resource).split('\n').filter(line => line.startsWith('some '));
  if (lines.length !== 1) return false;
  const match = /^some\s+avg10=(\d+(?:\.\d+)?)\s+avg60=(\d+(?:\.\d+)?)\s+avg300=(\d+(?:\.\d+)?)\s+total=\d+$/.exec(lines[0]);
  return !!match && within(Number(match[1]), limit) && within(Number(match[2]), limit)
    && within(Number(match[3]), 100);
}

// Only for a local pair explicitly permitted by instance policy. Linux PSI
// reports the percentage of time with at least one task stalled ("some").
function validLimits(limits) {
  if (!limits || typeof limits !== 'object') return false;
  const { minAvailableMiB, maxLoad1, maxCpuPressure, maxMemoryPressure, maxIoPressure } = limits;
  return Number.isFinite(minAvailableMiB) && minAvailableMiB > 0 && within(maxLoad1, 1e5)
    && [maxCpuPressure, maxMemoryPressure, maxIoPressure].every(n => within(n, 100));
}

function localCapacity(limits) {
  try {
    if (!validLimits(limits)) return false;
    const { minAvailableMiB, maxLoad1, maxCpuPressure, maxMemoryPressure, maxIoPressure } = limits;
    const memory = read('/proc/meminfo').split('\n').filter(line => line.startsWith('MemAvailable:'));
    if (memory.length !== 1) return false;
    const available = Number(/^MemAvailable:\s+(\d+)\s+kB$/.exec(memory[0])?.[1]);
    const load = Number(/^(\d+(?:\.\d+)?)\s/.exec(read('/proc/loadavg'))?.[1]);
    return Number.isSafeInteger(available) && available >= minAvailableMiB * 1024 && within(load, maxLoad1)
      && pressureWithin('cpu', maxCpuPressure) && pressureWithin('memory', maxMemoryPressure)
      && pressureWithin('io', maxIoPressure);
  } catch {
    return false;
  }
}

module.exports = { validLimits, independentDeviceCapacity, localCapacity };
