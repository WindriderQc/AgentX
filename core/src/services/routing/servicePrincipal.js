'use strict';

const { PRINCIPAL_MODEL_ALIAS, resolvePrincipalAlias } = require('./principalAlias');
const { DESCRIPTION_TTL_MS } = require('./topologyRoleRouting');

const WAIT_MS = 45_000;
const TRANSITIONS = new Set(['none_active', 'transitional', 'topology_switch_in_progress']);

// This loop only reads routing evidence. An inference attempt is deliberately
// outside it, even when a role changes again during admission.
async function servicePrincipal(readSnapshot, { signal, now = Date.now,
  wait = require('node:timers/promises').setTimeout } = {}) {
  const deadline = now() + WAIT_MS;
  const timeout = AbortSignal.timeout(WAIT_MS);
  const reading = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let refusal;
  const expired = () => refusal || Object.assign(new Error('The principal role did not resolve in time'), {
    code: 'PRINCIPAL_MODEL_UNAVAILABLE', statusCode: 409, reason: 'topology_unavailable'
  });
  try {
    for (;;) {
      reading.throwIfAborted();
      if (now() >= deadline) throw expired();
      const snapshot = await readSnapshot({
        includeCatalog: false, principalOnly: true, maxAgeMs: DESCRIPTION_TTL_MS, signal: reading
      });
      reading.throwIfAborted();
      if (now() >= deadline) throw expired();
      try {
        const target = resolvePrincipalAlias(snapshot, PRINCIPAL_MODEL_ALIAS);
        return { snapshot, target, retry: { waitForWorkload: true, interactiveWaitMs: WAIT_MS, workloadWaitUntil: deadline } };
      } catch (error) {
        if (error.code !== 'PRINCIPAL_MODEL_UNAVAILABLE' || !TRANSITIONS.has(error.reason)
          || snapshot.principalTopology?.topology?.configuredModeAvailable === false
          || now() + DESCRIPTION_TTL_MS >= deadline) throw error;
        refusal = error;
      }
      await wait(DESCRIPTION_TTL_MS, undefined, { signal: reading });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw expired();
    throw error;
  }
}

module.exports = { servicePrincipal };
