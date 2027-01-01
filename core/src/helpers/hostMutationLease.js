'use strict';

const crypto = require('crypto');
const { requestPrincipal } = require('./requestCaller');
const { HOST_SCOPE } = require('../services/runtimeDeployGate');
const { runRuntimeMutation } = require('../services/runtimeMutationLeaseService');

// One service call that changes a single host. The lease names that host, so
// other hosts keep serving while it is held or quarantined. `refusals` are
// codes the service raises only before its first effect: they release the
// lease, and every other failure keeps the fail-closed quarantine.
function runHostMutation(req, hostUrl, action, refusals, call) {
  return runRuntimeMutation({
    principal: requestPrincipal(req),
    requestId: `${action}:${crypto.randomUUID()}`,
    scope: HOST_SCOPE,
    hosts: [hostUrl]
  }, async proof => {
    try {
      return await call(proof);
    } catch (error) {
      if (refusals.includes(error?.code)) throw proof.refuseBeforeEffect(error);
      throw error;
    }
  });
}

module.exports = { runHostMutation };
