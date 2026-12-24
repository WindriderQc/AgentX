'use strict';

const { randomUUID } = require('node:crypto');
// The stream is silent while a person decides; proxies close idle responses.
const KEEPALIVE_MS = 15000;

// The page that holds the live turn receives each request with a one-time token.
// The token is neither stored nor returned by any other route, so knowing the
// session and turn is not enough to answer.
function presentApproval(event, entry, activity) {
  if (activity.kind === 'approval_settled') {
    clearInterval(entry?.approvals?.get(activity.approvalId)?.keepalive);
    entry?.approvals?.delete(activity.approvalId);
    event('status', { phase: 'activity', activity });
    return;
  }
  const { respond, ...approval } = activity.approval;
  if (!entry || entry.streamClosed || entry.detached) {
    // Nobody can see this request. Refuse now instead of holding the engine.
    void respond('deny').catch(() => {});
    return;
  }
  const token = randomUUID();
  const keepalive = setInterval(() => event('keepalive', {}), KEEPALIVE_MS); keepalive.unref();
  (entry.approvals ||= new Map()).set(approval.id, { token, respond, keepalive });
  event('status', { phase: 'activity', activity: { kind: 'approval', agentId: activity.agentId, approval: { ...approval, token } } });
}

function registerApprovalRoute(router, prefix, { activePersonaTurns, packId, validClientTurnId, envelope, fail }) {
  router.post(`${prefix}/sessions/:sessionId/approval`, async (req, res) => {
    const { turnId, approvalId, token, choice } = req.body || {};
    if (!validClientTurnId(turnId) || typeof approvalId !== 'string' || typeof token !== 'string'
        || !['once', 'always', 'deny'].includes(choice)) {
      return fail(res, 400, 'A valid turn, request and choice are required', 'NATIVE_APPROVAL_INVALID');
    }
    const entry = activePersonaTurns.get(req.params.sessionId);
    const row = entry?.approvals?.get(approvalId);
    if (!row || entry.clientTurnId !== turnId || entry.snapshot?.packId !== packId || entry.snapshot.scopeId !== 'personal'
        || entry.interrupted || entry.abort.signal.aborted) {
      return fail(res, 409, 'This request is no longer waiting', 'NATIVE_APPROVAL_CLOSED');
    }
    if (row.token !== token) return fail(res, 403, 'This page cannot answer the request', 'NATIVE_APPROVAL_TOKEN');
    try {
      return envelope(res, { approvalId, choice, state: await row.respond(choice) });
    } catch (error) {
      return fail(res, error.statusCode || 503, error.message, error.code || 'NATIVE_APPROVAL_FAILED');
    }
  });
}

module.exports = { presentApproval, registerApprovalRoute };
