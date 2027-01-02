'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { describeRoutes, selectRoute } = require('../../src/services/agentConsultationRoutes');
const { addressedMember } = require('./team-address');
const { instanceVoice } = require('./persona-catalog');
const { sourceTransferError } = require('../../src/services/conversations/protectedSources');

// Presentation only. Never register readers as selectable session agents or public personas.
function readerPersona({ member, names }, env) {
  return { id: member, name: names[0], alias: names[1] || '', voice: instanceVoice(member, {}, env),
    network: member === env.AGENTX_NETWORK_READER };
}

function readerPersonas(env) {
  return describeRoutes(env).filter(row => row.names).map(row => readerPersona(row, env));
}

// Acknowledgement of the owner's request, not evidence that a tool succeeded.
function consultationTarget({ env, text, session, backend, ownerScreen, childSafe }) {
  if (!ownerScreen || childSafe || session.ephemeral || session.scopeId !== 'personal' ||
      session.packId !== 'personal_operator' || backend !== 'hermes') return null;
  const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const match = /^(?:(?:hey |eille )?nestor[\s,:!]+)?(?:peux[- ]tu |pourrais[- ]tu )?(demander? a|consulter?|consult|ask)\s+(?:(?:la|le|ma|mon|the|my) )?(.+)$/u.exec(fold(text));
  if (!match) return null;
  const team = require('./team-address').teamMembers(env);
  const candidates = describeRoutes(env).filter(row => row.runtime === 'hermes' && row.configured).filter(row => {
    const names = row.names || team.find(m => m.agentId === row.member)?.names || [];
    return names.map(fold).some(name => match[2].startsWith(name) && /^(?:$|[\s,.:!?])/.test(match[2].slice(name.length)));
  });
  if (candidates.length !== 1) return null;
  const { member, names } = candidates[0];
  const titles = ['ask', 'consult'].includes(match[1]) ? { secretary: 'the secretary', comptable: 'the accountant' }
    : { secretary: 'la secrétaire', comptable: 'le comptable' };
  return names?.[0] || titles[member] || member;
}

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
  const speaker = { agentId: member.agentId, name: member.label, personaId: member.agentId };
  const hash = createHash('sha256').update(JSON.stringify(['direct', session.sessionId, turnId])).digest('hex');
  const requestId = hash.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const answer = async () => {
    const { operate, admitCloud } = require('../../src/services/agentConsultationService');
    const direct = { sessionId: session.sessionId, routeId: route.routeId };
    // A resubmitted turn reads its original request, whatever the budget says now.
    const earlier = await operate({ action: 'status', requestId }, direct).catch(error => {
      if (error.code !== 'CONSULTATION_NOT_FOUND') throw error;
      return null;
    });
    if (!earlier || earlier.state === 'received') {
      try { await admitCloud(member.agentId); } catch {
        // A closed budget and an unreadable one both mean that nothing was sent.
        throw Object.assign(new Error(member.label + ' est indisponible : le budget cloud ne l’autorise pas pour le moment. Rien n’a été envoyé.'),
          { code: 'CLOUD_DELEGATION_NOT_ADMITTED', statusCode: 503 });
      }
    }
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
  return { answer, speaker, presentation: readerPersona(route, env) };
}
module.exports = { privateReader, consultationTarget, readerPersonas };
