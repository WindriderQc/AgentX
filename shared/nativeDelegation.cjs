'use strict';

// OpenClaw's delegation controls carry no Core source payload.
const names = new Set(['agents_list', 'sessions_spawn', 'sessions_yield']);
const isDelegationTool = name => names.has(name);
// A single delivery may settle several children that the requester awaited together.
function requesterSettleChildren(sessionKey, runId) {
  if (typeof sessionKey !== 'string' || typeof runId !== 'string') return null;
  const prefix = `announce:requester-settle:${sessionKey.split(':')[1]}:${sessionKey}:`;
  if (!runId.startsWith(prefix)) return null;
  const match = /^([a-f0-9,-]+)(?::yield-\d+)?(?::retry-\d+)?$/.exec(runId.slice(prefix.length));
  if (!match) return null;
  const ids = match[1].split(',');
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  return ids.every(id => uuid.test(id)) && new Set(ids).size === ids.length ? ids : null;
}

function requesterSettleChild(sessionKey, runId) {
  const ids = requesterSettleChildren(sessionKey, runId);
  return ids?.length === 1 ? ids[0] : null;
}

module.exports = { isDelegationTool, requesterSettleChildren, requesterSettleChild };
