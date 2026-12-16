'use strict';

// Caller labels on the private API are declared, never authenticated identities.
// Do not persist arbitrary headers, request bodies or credentials as provenance.
const LABEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,95}$/;
function batchCaller(req) {
    const label = req.get('X-Service-Caller') || req.get('X-AgentX-Caller');
    return typeof label === 'string' && LABEL.test(label) ? label : null;
}

function stopIntent(req) {
    const caller = batchCaller(req);
    const { reason, confirm_caller: confirmCaller } = req.body || {};
    if ((reason != null && (typeof reason !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(reason)))
        || (confirmCaller != null && (!caller || !reason || typeof confirmCaller !== 'string' || !LABEL.test(confirmCaller)))) {
        throw Object.assign(new Error('Use a short reason code and declare a caller when confirming a cross-session stop.'), {
            statusCode: 400, code: 'INVALID_BATCH_STOP'
        });
    }
    return { caller, reason: reason || null, confirmCaller: confirmCaller || null };
}

module.exports = { batchCaller, stopIntent };
