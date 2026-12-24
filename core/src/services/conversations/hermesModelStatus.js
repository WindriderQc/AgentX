'use strict';

const { PRINCIPAL_MODEL_ALIAS } = require('../routing/principalAlias');
const { resolveGatewayTarget } = require('../../../integrations/runtime-bridges/llm-gateway/model-catalog');
const { requireProtectedBackend } = require('./protectedSources');

function usesCoreAlias(configured) {
  return configured === PRINCIPAL_MODEL_ALIAS || configured?.startsWith('agentx-host/');
}

async function readPin(configured, routing, signal) {
  const snapshot = await routing.getEffectiveSnapshot({ configuredOnly: true, signal });
  signal.throwIfAborted();
  return resolveGatewayTarget(snapshot, configured);
}

async function readConfiguredTarget(hermes, routing, signal) {
  const profile = hermes.configuredProfile ? await hermes.configuredProfile(signal) : null;
  const configured = hermes.configuredProfile ? profile?.model : await hermes.configuredModel(signal);
  signal.throwIfAborted();
  if (!usesCoreAlias(configured)) return configured;
  if (profile && profile.provider !== 'custom') return undefined;
  return (await readPin(configured, routing, signal))?.model;
}

// Read the current configured target, never the provider of a past turn. The
// shortcut and the owner tool share the same deadline and return no host,
// credentials, native history or diagnostic text.
async function readModelStatus(hermes, routing, signal) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(1500);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // A dependency can stall even after its signal is aborted.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(bounded.reason);
    bounded.addEventListener('abort', onAbort, { once: true });
  });
  let model;
  try {
    model = await Promise.race([aborted, readConfiguredTarget(hermes, routing, bounded)]);
    bounded.throwIfAborted();
  } catch {
    model = undefined;
  } finally {
    bounded.removeEventListener('abort', onAbort);
  }
  signal?.throwIfAborted();
  const source = 'hermes.personal.configuration';
  if (typeof model !== 'string' || usesCoreAlias(model) || model.includes('://')
    || !/^[a-z0-9][a-z0-9_./:+-]{0,199}$/i.test(model)) return { source, status: 'unavailable' };
  return { source, status: 'available', model, observedAt: new Date().toISOString() };
}

async function ownerModelStatus({ env = process.env, routing, signal } = {}) {
  requireProtectedBackend('hermes', env);
  const hermes = require('./hermesTransport').createHermesTransport({ env });
  return readModelStatus(hermes, routing, signal);
}

module.exports = { readModelStatus, ownerModelStatus, usesCoreAlias, readPin };
