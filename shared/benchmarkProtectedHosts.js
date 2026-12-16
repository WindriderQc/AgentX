'use strict';

const { hostUrlKey } = require('./ollamaHostConfig');
const { exactModelNamesMatch } = require('./artifactIdentity');

function refusal(message, code = 'BENCHMARK_HOST_PROTECTED') {
  return Object.assign(new Error(message), {
    code, statusCode: 409, admissionRefused: true
  });
}

function protectedBenchmarkHosts(raw = process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS) {
  if (!raw?.trim()) return new Set();
  try {
    return new Set(raw.split(',').map(value => {
      const url = new URL(value.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.search || url.hash || url.pathname !== '/') throw new Error();
      return hostUrlKey(url.href);
    }));
  } catch {
    throw refusal('Invalid AGENTX_BENCHMARK_PROTECTED_HOSTS; expected comma-separated HTTP(S) origins',
      'BENCHMARK_PROTECTED_HOSTS_INVALID');
  }
}

// The only exception is a judge that will use an existing pin without a
// claim. An omitted window inherits the pin. Recheck at native admission
// using the effective sharing set and Core's own pins, never client pins.
async function assertBenchmarkHosts({ hosts, sharedHosts = [], judges, loadPins, conflictsWithReserved = () => false }) {
  const protectedHosts = protectedBenchmarkHosts();
  if (!protectedHosts.size) return;
  const shared = new Set(sharedHosts.map(hostUrlKey));
  const held = new Set(hosts.map(hostUrlKey));
  const intents = Array.isArray(judges) ? judges : [];
  const reserved = [...held].filter(host => !shared.has(host));
  if (reserved.some(host => protectedHosts.has(host)) || conflictsWithReserved([...protectedHosts])) {
    throw refusal('Benchmark requires exclusive use of a protected host. Choose another execution or judge host.');
  }
  let pins;
  for (const host of protectedHosts) {
    const requested = intents.filter(judge => hostUrlKey(judge?.host) === host);
    if (!held.has(host) && !requested.length) continue;
    if (!shared.has(host) || !requested.length) {
      throw refusal('A protected host requires a shared judge with an explicit model.');
    }
    try { pins ??= await loadPins(); } catch { pins = []; }
    const entries = pins?.find(pin => hostUrlKey(pin.hostUrl || pin.host) === host)?.pinnedModels;
    if (!Array.isArray(entries) || !requested.every(judge => entries.some(pin =>
      typeof judge.model === 'string' && exactModelNamesMatch(pin?.model, judge.model)
      && Number.isSafeInteger(pin.contextSize) && pin.contextSize > 0
      && (judge.numCtx == null || judge.numCtx === pin.contextSize)))) {
      throw refusal('Protected judge host requires the exact pinned model and context. Choose a compatible judge.');
    }
  }
}

module.exports = { protectedBenchmarkHosts, assertBenchmarkHosts };
