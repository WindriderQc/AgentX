'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { describeRoutes, selectRoute } = require('../../src/services/agentConsultationRoutes');
const { addressedMember } = require('./team-address');
const { sourceTransferError } = require('../../src/services/conversations/protectedSources');

// Only a direct vocative selects a reader. A request to consult through
// the principal stays with the principal and its owner tool.
function privateReader({ env, session, text, ownerScreen, childSafe, backend, attachmentIds, turnId, signal }) {
  const readers = describeRoutes(env).filter(row => row.names).map(row => ({
    agentId: row.member, names: row.names.map(name => name.toLowerCase()), label: row.names[0]
  }));
  const member = addressedMember(text, readers);
  if (!member) return null;
  if (!ownerScreen || childSafe || session.scopeId !== 'personal' || session.packId !== 'personal_operator' ||
      session.ephemeral || backend !== 'hermes') {
    throw Object.assign(new Error('Consultation réservée à la session Hermes personnelle.'), {
      code: 'PRIVATE_READER_REQUIRED', statusCode: 403
    });
  }
  if (attachmentIds?.length) throw sourceTransferError();
  const route = selectRoute(env, member.agentId);
  const speaker = { agentId: member.agentId, name: member.label, personaId: null };
  const hash = createHash('sha256').update(JSON.stringify(['direct', session.sessionId, turnId])).digest('hex');
  const requestId = hash.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const answer = async () => {
    const { operate } = require('../../src/services/agentConsultationService');
    const direct = { sessionId: session.sessionId, routeId: route.routeId };
    let result = await operate({ action: 'request', requestId, member: member.agentId, question: text }, direct);
    const deadline = Date.now() + 180000;
    while (['running', 'dispatching'].includes(result.state) && Date.now() < deadline) {
      signal?.throwIfAborted();
      result = await operate({ action: 'status', requestId }, direct);
      if (result.state === 'running') await pause(300, undefined, { signal });
    }
    if (result.state !== 'completed' || !result.answer || result.member !== member.agentId ||
        result.runtime !== 'hermes' || result.access !== 'read' || !result.runId) {
      throw Object.assign(new Error('Consultation non confirmée. Vérifier la demande ' + requestId + ' sans la relancer.'),
        { code: 'READER_UNCONFIRMED', statusCode: 503 });
    }
    return { text: result.answer, tools: { ...result.evidence, requestId, runId: result.runId },
      metadata: { routingSource: 'hermes/' + member.agentId, model: result.evidence?.runtime?.model || '' },
      continuity: { status: 'ready', source: 'hermes', sessionKey: result.sessionKey } };
  };
  return { answer, speaker };
}
module.exports = { privateReader };
