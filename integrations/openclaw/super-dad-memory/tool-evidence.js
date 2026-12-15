import { requesterSettleChild, requesterSettleChildren } from '../../../shared/nativeDelegation.cjs';
import { createHash } from 'node:crypto';
import { isNativeToolCallId } from '../../../shared/nativeToolCallId.cjs';

// Compare inside the native adapter. Neither arguments, results nor their
// fingerprints leave it; Core receives only completed tool names and a loop.
const safeName = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(value) ? value : null;
const WAIT_TOOLS = new Set(['process', 'sessions_yield', 'sessions_history']);
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const fingerprint = value => createHash('sha256').update(canonical(value)).digest('hex');

function successful(result, tool) {
  if (result.isError === true || result.error || result.status === 'error') return false;
  const payloads = [];
  for (const part of result.content || []) {
    if (part.type !== 'text') continue;
    try {
      const data = JSON.parse(part.text);
      if (data?.ok === false || data?.status === 'error' || data?.isError === true || data?.error) return false;
      payloads.push(data?.data || data);
    } catch { /* plain text is an observed result too */ }
  }
  if (['list_personal_tasks', 'agentx__list_personal_tasks'].includes(tool)) return payloads.some(data => Array.isArray(data?.tasks));
  if (['personal_briefing', 'agentx__personal_briefing'].includes(tool)) return payloads.some(data => Number.isInteger(data?.counts?.open) && data.counts.open >= 0);
  return result.content.length > 0;
}

// Every child named by the delivery must have its own accepted spawn in this parent run.
function settledChildren(calls, results, sessionKey, deliveredBy) {
  const ids = requesterSettleChildren(sessionKey, deliveredBy);
  if (!ids) return null;
  const acceptedChildren = new Map();
  for (const call of calls) {
    if (call.identity !== 'sessions_spawn' && !(call.wrapped && call.identity === 'openclaw:core:sessions_spawn')) continue;
    const result = results.get(call.id);
    if (!Array.isArray(result?.content) || !successful(result, call.tool)) continue;
    const native = call.wrapped ? result.details?.result : result;
    if (call.wrapped && (result.details?.tool?.id !== 'openclaw:core:sessions_spawn' || native?.isError)) continue;
    const accepted = native?.details;
    if (accepted?.status !== 'accepted' || !ids.includes(accepted.runId)) continue;
    const agent = /^agent:([a-z0-9][a-z0-9_-]{0,63}):subagent:[a-f0-9-]+$/.exec(accepted.childSessionKey || '');
    if (agent && (!call.args?.agentId || call.args.agentId === agent[1])) {
      if (acceptedChildren.has(accepted.runId)) return null;
      acceptedChildren.set(accepted.runId, { agentId: agent[1], runId: accepted.runId });
    }
  }
  return acceptedChildren.size === ids.length ? ids.map(id => acceptedChildren.get(id)) : null;
}

export function nativeToolChecks(history, sessionKey, runId, deliveredBy) {
  const unavailable = { status: 'unavailable', runId, completedTools: [], loop: null };
  if (history?.sessionKey !== sessionKey || !Array.isArray(history.messages)) return unavailable;
  const calls = [], results = new Map(), seen = new Set();
  let inside = false;
  for (const row of history.messages) {
    if (row?.role === 'assistant') {
      inside = row.__openclaw?.runId === runId;
      if (!inside || !Array.isArray(row.content)) continue;
      for (const part of row.content) {
        if (part?.type !== 'toolCall' || !safeName(part.name) || !isNativeToolCallId(part.id)) continue;
        if (seen.has(part.id)) continue;
        seen.add(part.id);
        const wrapped = part.name === 'tool_call' && safeName(part.arguments?.id);
        calls.push({ id: part.id, tool: wrapped ? wrapped.split(':').at(-1) : part.name,
          identity: wrapped || part.name, wrapped: Boolean(wrapped), args: wrapped ? part.arguments.args : part.arguments });
      }
    } else if (inside && row?.role === 'toolResult' && isNativeToolCallId(row.toolCallId)) {
      if (!row.__openclaw?.runId || row.__openclaw.runId === runId) results.set(row.toolCallId, row);
    } else if (row?.role === 'user') inside = false;
  }
  const completedTools = new Set();
  let previous, repeats = 0, loop = null;
  for (const call of calls) {
    const result = results.get(call.id);
    if (!result || !Array.isArray(result.content)) { previous = null; repeats = 0; continue; }
    if (successful(result, call.tool)) completedTools.add(call.tool);
    const key = fingerprint([call.identity, call.args ?? {}, result.content, result.isError === true]);
    repeats = key === previous ? repeats + 1 : 1;
    previous = key;
    if (!WAIT_TOOLS.has(call.tool) && repeats >= 4 && !loop) loop = { tool: call.tool, repetitions: repeats };
  }
  const checks = { status: 'observed', runId, completedTools: [...completedTools], loop };
  if (deliveredBy?.startsWith('announce:requester-settle:')) {
    const children = settledChildren(calls, results, sessionKey, deliveredBy);
    checks.settledChild = children?.length === 1 ? children[0] : null;
    if (children?.length > 1) checks.settledChildren = children;
  }
  return checks;
}

// Follow only accepted spawns made by a parent that yielded in this turn.
// The current continuation can be asking for admission before it is persisted.
export function nativeSettlementPath(history, sessionKey, rootRunId, continuationId) {
  if (!requesterSettleChild(sessionKey, continuationId) || history?.sessionKey !== sessionKey
      || !Array.isArray(history.messages)) return null;
  const runs = history.messages.filter(row => row?.role === 'assistant').map(row => row.__openclaw?.runId);
  const start = runs.indexOf(rootRunId);
  if (start < 0 || runs.slice(start + 1).some(id => id !== rootRunId && id?.startsWith('resp_'))) return null;
  const parents = new Map([[rootRunId, []]]);
  for (const id of new Set([...runs.slice(start + 1), continuationId])) {
    if (!requesterSettleChild(sessionKey, id)) continue;
    for (const [parentRunId, path] of parents) {
      const checks = nativeToolChecks(history, sessionKey, parentRunId, id);
      if (checks.settledChild && checks.completedTools.includes('sessions_yield')) {
        const next = [...path, { ...checks.settledChild, parentRunId, deliveryRunId: id }];
        if (id === continuationId) return next;
        parents.set(id, next);
        break;
      }
    }
  }
  return null;
}
