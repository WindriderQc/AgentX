'use strict';
const { withContextRefusal } = require('./routing/contextIntegrityPolicy');

const crypto = require('crypto');
const fetch = require('node-fetch');
const { getFetchOptions } = require('../helpers/httpAgent');
const { beginRuntimeMutation } = require('./runtimeMutationLeaseService');
const { HOST_SCOPE } = require('./runtimeDeployGate');
const { enforceHostPin } = require('./hostPinGuard');
const { storeEndpoints } = require('./ollamaModelStores');

const DEFAULT_PULL_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_RUNTIME_TIMEOUT_MS = 10 * 60 * 1000;

function positiveTimeout(raw, fallback) {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function readError(response) {
  const text = await response.text().catch(() => '');
  if (!text) return `HTTP ${response.status} ${response.statusText || ''}`.trim();
  try {
    const parsed = JSON.parse(text);
    return parsed.error || parsed.message || text;
  } catch {
    return text;
  }
}

function parseExactJson(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function hasExactMutationTerminal({ terminal, response, raw, data }) {
  const errorFree = data && typeof data === 'object' && !Array.isArray(data)
    && typeof data.error !== 'string';
  if (terminal === 'pull') return errorFree && data.status === 'success';
  if (terminal === 'generate') return errorFree && data.done === true;
  if (terminal === 'delete') {
    return (response.status === 200 || response.status === 204) && String(raw || '').trim() === '';
  }
  return false;
}

async function requestOllama(host, path, {
  method = 'POST', body, timeoutMs, signal, terminal
} = {}) {
  const url = `${host}${path}`;
  const response = await fetch(url, getFetchOptions(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeout: timeoutMs,
    signal
  }));

  if (!response.ok) {
    const error = new Error(await readError(response));
    error.statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
    error.code = 'OLLAMA_MUTATION_TERMINAL_UNVERIFIED';
    throw error;
  }

  const raw = response.status === 204 ? '' : await response.text();
  const data = raw.trim() ? parseExactJson(raw) : null;
  if (!hasExactMutationTerminal({ terminal, response, raw, data })) {
    const error = new Error(`Ollama ${terminal || 'mutation'} response ended without its exact terminal receipt`);
    error.code = 'OLLAMA_MUTATION_TERMINAL_INVALID';
    throw error;
  }
  return data;
}

// What a mutation changes decides what its lease covers. A start or a stop
// changes what the host's device holds in memory: a host lease, which fences
// that host and the other endpoints of its device. A pull or a delete changes
// the host's model store, which an endpoint on another device may read (a CPU
// instance pointed at the GPU instance's store): a host lease over every
// endpoint of that store when the instance declares it, global maintenance
// when nothing says who else reads it.
const DEVICE_ACTIONS = new Set(['start', 'stop']);

function leaseCoverage(action, host, name) {
  const hosts = DEVICE_ACTIONS.has(action) ? [host] : storeEndpoints(host);
  return hosts ? { scope: HOST_SCOPE, hosts } : { scope: `ollama-${action}:${host}:${name}` };
}

async function runRuntimeMutation({ host, name, action, principal, signal, timeoutMs }, task) {
  // An unreadable store declaration refuses the mutation here, before a lease.
  const coverage = leaseCoverage(action, host, name);
  const lifecycle = await beginRuntimeMutation({
    principal: principal || 'core-runtime-mutation',
    requestId: `ollama-${action}:${crypto.randomUUID()}`,
    ...coverage,
    ttlMs: timeoutMs,
    signal
  });
  try {
    lifecycle.markDispatched();
    const result = await task(lifecycle.signal);
    lifecycle.assertActive();
    await lifecycle.complete();
    return result;
  } catch (error) {
    // Any response without the endpoint's exact success receipt is ambiguous:
    // Ollama may have applied the mutation before returning a 4xx/5xx or losing
    // the connection. Keep maintenance UNKNOWN until fenced recovery verifies
    // or compensates the side effect; an HTTP status is not a terminal proof.
    await lifecycle.abandon(error).catch(quarantineError => { error.quarantineError = quarantineError; });
    throw error;
  }
}

async function pullModel(host, name, options = {}) {
  const timeoutMs = positiveTimeout(process.env.OLLAMA_PULL_TIMEOUT_MS, DEFAULT_PULL_TIMEOUT_MS);
  return runRuntimeMutation({ host, name, action: 'pull', principal: options.principal, signal: options.signal, timeoutMs }, async signal => {
    await requestOllama(host, '/api/pull', {
      body: { name, stream: false }, timeoutMs, signal, terminal: 'pull'
    });
    return { action: 'pull', host, name };
  });
}

// On a pinned host a start loads the pinned model exactly as the pin does
// (context, threads, residency); another model is refused (HOST_PIN_MISMATCH).
async function startModel(host, name, keepAlive = '10m', options = {}) {
  const timeoutMs = positiveTimeout(process.env.OLLAMA_MODEL_START_TIMEOUT_MS, DEFAULT_RUNTIME_TIMEOUT_MS);
  const pref = await (options.hostPreferenceService || require('./hostPreferenceService')).getByHost(host);
  const pinned = enforceHostPin(pref, { hostUrl: host, model: name });
  if (!pinned.unpinned) keepAlive = pinned.keepAlive;
  return runRuntimeMutation({ host, name, action: 'start', principal: options.principal, signal: options.signal, timeoutMs }, async signal => {
    await requestOllama(host, '/api/generate', {
      body: withContextRefusal({ model: name, prompt: '', stream: false, keep_alive: keepAlive,
        ...(!pinned.unpinned && Object.keys(pinned.options).length > 0 && { options: pinned.options }) }),
      timeoutMs,
      signal,
      terminal: 'generate'
    });
    return { action: 'start', host, name, keepAlive };
  });
}

async function stopModel(host, name, options = {}) {
  return runRuntimeMutation({ host, name, action: 'stop', principal: options.principal, signal: options.signal, timeoutMs: 30_000 }, async signal => {
    await requestOllama(host, '/api/generate', {
      body: { model: name, prompt: '', stream: false, keep_alive: 0 },
      timeoutMs: 30_000,
      signal,
      terminal: 'generate'
    });
    return { action: 'stop', host, name };
  });
}

async function deleteModel(host, name, options = {}) {
  return runRuntimeMutation({ host, name, action: 'delete', principal: options.principal, signal: options.signal, timeoutMs: 60_000 }, async signal => {
    await requestOllama(host, '/api/delete', {
      method: 'DELETE',
      body: { name },
      timeoutMs: 60_000,
      signal,
      terminal: 'delete'
    });
    return { action: 'delete', host, name };
  });
}

module.exports = {
  pullModel,
  startModel,
  stopModel,
  deleteModel,
  DEFAULT_PULL_TIMEOUT_MS,
  DEFAULT_RUNTIME_TIMEOUT_MS,
  _internal: { hasExactMutationTerminal, parseExactJson, requestOllama, runRuntimeMutation }
};
