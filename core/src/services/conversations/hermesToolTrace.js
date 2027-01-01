'use strict';

const { createHash } = require('node:crypto');

const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const toolName = /^[a-zA-Z][a-zA-Z0-9._:-]{0,119}$/;

// Only call this from the native run stream, after checking run identity.
// Never trust a caller header, arguments or tool output to bind a channel or effect.
function traceTool(state, source, event) {
  const type = event.event || event.type;
  if (!['tool.started', 'tool.completed', 'tool.failed', 'tool.denied'].includes(type)
      || !state.runId || event.run_id !== state.runId
      || typeof state.sessionKey !== 'string' || !state.sessionKey
      || typeof event.tool_call_id !== 'string' || !event.tool_call_id || event.tool_call_id.length > 512
      || typeof event.tool !== 'string' || !toolName.test(event.tool)
      || typeof source !== 'string' || !/^hermes\/[A-Za-z0-9_-]{1,48}$/.test(source)) return state;
  const profile = source.slice(7);
  const call = hash('call', profile, state.sessionKey, event.tool_call_id, event.tool);
  const channel = ['text', 'voice'].includes(state.channel) ? state.channel : 'api';
  const outcome = type === 'tool.started' ? 'attempted' : type === 'tool.denied' ? 'refused'
    : type === 'tool.failed' || event.error || event.is_error ? 'failed' : 'returned';
  const trace = [...(state.toolTrace || [])];
  const prior = trace.findIndex(row => row.call === call);
  const row = { profile, channel, tool: event.tool, call,
    turn: hash('turn', profile, state.runId, state.turnId), outcome };
  if (prior < 0) {
    if (trace.length >= 256) return { ...state, toolTraceTruncated: true };
    trace.push(row);
  } else {
    if (outcome === 'attempted' || trace[prior].outcome === outcome) return state;
    if (trace[prior].outcome !== 'attempted') row.outcome = 'conflict';
    trace[prior] = row;
  }
  return { ...state, toolTrace: trace };
}

module.exports = { traceTool };
