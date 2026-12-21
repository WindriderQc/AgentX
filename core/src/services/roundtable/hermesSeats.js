'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { describeRoutes, selectRoute, OPENCLAW } = require('../agentConsultationRoutes');
const { protectedSourcesLocalOnly } = require('../conversations/protectedSources');
const { openClawRetired } = require('../openClawRetirement');

// Only corresponding members explicitly configured for read access. Private
// reviewers, action profiles and unrelated readers never become seats.
function listHermesAgents(env = process.env) {
  if (!openClawRetired(env) || protectedSourcesLocalOnly(env) ||
    !['true', '1', 'yes', 'on'].includes(String(env.ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED).toLowerCase())) return [];
  return describeRoutes(env).filter(route => OPENCLAW.includes(route.member)
    && route.runtime === 'hermes' && route.configured && route.access === 'read')
    .map(route => ({ id: route.member, name: route.member, runtime: 'hermes' }));
}

function validateSeat(agentId, env) {
  if (!listHermesAgents(env).some(agent => agent.id === agentId)) throw new Error('Read-only Hermes Council seat unavailable');
  return selectRoute(env, agentId);
}

// The Council, seat and round determine the single consultation identity.
// An interrupted poll is never replaced by a new run.
async function callHermes(agent, prompt, context, deps) {
  const member = agent.agentId;
  const route = validateSeat(member, deps.env);
  if (!context.roundtableId || !Number.isSafeInteger(context.round) || context.round < 0 || prompt.length > 8000)
    throw new Error('Invalid Council identity or consultation length');
  const sessionId = 'council:' + context.roundtableId;
  const direct = { sessionId, routeId: route.routeId };
  const requestId = createHash('sha256').update(JSON.stringify([sessionId, member, context.round]))
    .digest('hex').slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const operate = deps.consult || require('../agentConsultationService').operate;
  const signal = AbortSignal.any([AbortSignal.timeout(context.timeoutMs), ...(context.signal ? [context.signal] : [])]);
  const wait = async input => {
    signal.throwIfAborted();
    let abort;
    try {
      return await Promise.race([operate(input, direct), new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      })]);
    } finally { signal.removeEventListener('abort', abort); }
  };
  try {
    let row = await wait({ action: 'request', requestId, member, question: prompt });
    while (row?.requestId === requestId && row.member === member && row.runtime === 'hermes'
      && row.profile === route.profile && row.access === 'read') {
      if (row.state === 'completed' && row.evidence?.authority === 'hermes/' + member
        && row.runId && row.runId === row.evidence.runId && typeof row.answer === 'string' && row.answer.trim()) {
        return { response: row.answer, target: 'hermes://' + member, hostName: 'hermes', runtimeRef: row.runId };
      }
      if (!['received', 'dispatching', 'running'].includes(row.state)) break;
      row = await wait({ action: 'status', requestId });
      if (row?.state === 'running' || row?.state === 'dispatching') await pause(500, undefined, { signal });
    }
  } catch { /* Keep the consultation journal, never forward private errors. */ }
  throw new Error('Hermes Council turn unconfirmed. Inspect the original consultation.');
}

module.exports = { callHermes, listHermesAgents, validateSeat };
