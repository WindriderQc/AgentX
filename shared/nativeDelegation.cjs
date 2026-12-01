'use strict';

// OpenClaw's delegation controls carry no Core source payload.
const names = new Set(['agents_list', 'sessions_spawn', 'sessions_yield']);
const isDelegationTool = name => names.has(name);
// A requester-settle run identifies one returned child in the requester's session.
function requesterSettleChild(sessionKey, runId) {
  if (typeof sessionKey !== 'string' || typeof runId !== 'string') return null;
  const prefix = `announce:requester-settle:${sessionKey.split(':')[1]}:${sessionKey}:`;
  if (!runId.startsWith(prefix)) return null;
  return /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?::yield-\d+)?(?::retry-\d+)?$/.exec(runId.slice(prefix.length))?.[1] || null;
}

module.exports = { isDelegationTool, requesterSettleChild };
