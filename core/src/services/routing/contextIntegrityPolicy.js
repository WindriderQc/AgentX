'use strict';

const { readRuntimeVersion } = require('./ollamaRuntimeVersion');

// Both controls are implemented in this tagged server: truncate preserves the
// complete prompt; shift changes the scheduler's runner configuration, which
// disables context shifting. JSON field presence alone is not sufficient.
// https://github.com/ollama/ollama/blob/v0.30.10/server/sched.go
// https://github.com/ollama/ollama/blob/v0.30.10/llm/llama_server.go
const MINIMUM_VERSION = [0, 30, 10];

function supportsRefusal(version) {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  for (let index = 0; index < 3; index++) {
    const component = Number(match[index + 1]);
    if (component !== MINIMUM_VERSION[index]) return component > MINIMUM_VERSION[index];
  }
  return true;
}

// A downstream build needs independent operator qualification. Matching the
// base version alone would silently admit every fork on every host.
function qualifiedBuild(hostUrl, version) {
  if (typeof version !== 'string' || version.length > 160 || typeof hostUrl !== 'string') return false;
  const match = /^(\d+\.\d+\.\d+)\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.exec(version);
  if (!match || !supportsRefusal(match[1])) return false;
  const raw = process.env.AGENTX_OLLAMA_QUALIFIED_BUILDS_JSON;
  if (!raw) return false;
  try {
    const builds = JSON.parse(raw);
    const host = hostUrl.replace(/\/+$/, '');
    return Boolean(host && builds && typeof builds === 'object' && !Array.isArray(builds)
      && Object.hasOwn(builds, host) && builds[host] === version);
  } catch { return false; }
}

async function isControlledProbe(options, dependencies) {
  // The distributed admission validates this exact Core-owned workload before
  // dispatch. A direct lane or a caller-provided claim alone is not an opt-out.
  if (options.principal !== 'benchmark-service'
    || !(options.workloadAdmissionId && options.workloadGeneration)) return false;
  // Batch warmups, scoring and judges use the production runner, including on
  // an exclusively reserved host. Only Profiler exercises other runner modes.
  const reservesHost = dependencies.profilerReservesHost || defaultProfilerReservesHost;
  return reservesHost({ id: options.workloadAdmissionId, generation: options.workloadGeneration,
    host: options.hostUrl });
}

async function defaultProfilerReservesHost(query) {
  // Never wait on a disconnected database: Mongoose would buffer the query.
  if (require('mongoose').connection.readyState !== 1) return false;
  return require('../runtimeWorkloadAdmission').profilerReservesHost(query);
}

function withContextRefusal(payload, mode) {
  return mode === 'embed' ? { ...payload, truncate: false } : { ...payload, truncate: false, shift: false };
}

async function protectContext(options, dependencies = {}) {
  const { hostUrl, payload, mode, signal, principal, admissionKind } = options;
  if ((principal === 'core-session-hold' && admissionKind === 'session-hold-warm')
    || await isControlledProbe(options, dependencies)) return payload;
  signal?.throwIfAborted();
  const read = dependencies.readRuntimeVersion || readRuntimeVersion;
  const version = await read(hostUrl, dependencies.fetch, signal);
  signal?.throwIfAborted();
  if (!supportsRefusal(version) && !qualifiedBuild(hostUrl, version)) {
    throw Object.assign(new Error('This runtime cannot enforce context overflow refusal. Ollama 0.30.10 or a later stable version is required; no inference was dispatched.'), {
      code: 'INFERENCE_CONTEXT_POLICY_UNAVAILABLE', statusCode: 503,
      // This check precedes admission and dispatch. A different eligible host
      // may serve the turn, but retrying this same runtime cannot fix it.
      failure: { cause: 'INFERENCE_CONTEXT_POLICY_UNAVAILABLE', retryable: false, safeToRetry: true },
    });
  }
  return withContextRefusal(payload, mode);
}

module.exports = { protectContext, supportsRefusal, withContextRefusal };
