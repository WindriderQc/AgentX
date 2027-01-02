'use strict';

const { createHash } = require('node:crypto');
const hash = text => createHash('sha256').update(text).digest('hex');
const fail = (message, code = 'CONSULTATION_INVALID') => Object.assign(new Error(message), { code });
const { selectRoute } = require('./agentConsultationRoutes');
const { createHermesConsultations, nativeKey } = require('./hermesConsultation');
const { requireProtectedBackend, nativeInputOnly, sourceTransferError } = require('./conversations/protectedSources');
const directKey = (direct, member) => direct ? hash(JSON.stringify([direct.sessionId, direct.routeId, member])) : undefined;
const scope = { packId: 'personal_operator', scopeId: 'personal' };

// A replaceable harness asks Core to consult an installed native collaborator.
// Requests, dispatch fences, answers and evidence live in canonical conversations.
// A lost response NEVER authorizes another launch, even after a process restart.
function createConsultations({ conversations, execute, observe, fetchImpl, recordUsage, env = process.env } = {}) {
  conversations ||= require('./surfaceConversationService').forSurface('agent-consultations');
  const native = require('../../surfaces/household/personal-continuity');
  observe ||= native.createNestorClient({ env });
  execute ||= require('../../surfaces/household/conversation-agent').createAgentClient({ env, continuity: observe });
  const hermes = createHermesConsultations({ env, conversations, fetchImpl, recordUsage });
  const isHermes = row => row.consultation.runtime === 'hermes';
  const pending = new Map();
  const query = sessionId => ({ sessionId, ...scope });
  const view = row => ({ authority: 'agentx.core', requestId: row.consultation.requestId, member: row.agentId,
    runtime: row.consultation.runtime || 'openclaw', profile: row.consultation.profile || row.agentId,
    ...(row.consultation.access && { access: row.consultation.access }),
    state: row.consultation.state, sessionId: row.sessionId,
    sessionKey: row.consultation.sessionKey, runId: row.consultation.runId || null,
    ...(row.consultation.reason ? { reason: row.consultation.reason } : {}),
    ...(row.consultation.state === 'completed' ? { resultAvailable: true } : {}),
    instruction: 'Poll this same requestId. Never launch a replacement for a running or uncertain request.' });
  async function result(row) {
    let turn = await conversations.getTurn({ ...query(row.sessionId), traceId: row.consultation.requestId });
    if (!isHermes(row) && turn && !turn.toolEvidence?.toolChecks && row.consultation.runId) {
      try {
        const native = await observe({ operation: 'turn', sessionKey: row.consultation.sessionKey, runId: row.consultation.runId });
        if (native.ok === true && native.authority === 'openclaw.nestor' && native.operation === 'turn'
          && native.run?.sessionKey === row.consultation.sessionKey && native.run.runId === row.consultation.runId
          && native.run.status === 'completed' && native.toolChecks?.status === 'observed'
          && native.toolChecks.runId === row.consultation.runId && Array.isArray(native.toolChecks.completedTools)) {
          // Supplement old results from the exact native transcript. Never
          // promote an unknown domain receipt into a verified business result.
          turn = await conversations.updateTurn({ ...query(row.sessionId), traceId: row.consultation.requestId },
            { $set: { toolEvidence: { ...turn.toolEvidence, toolChecks: native.toolChecks } } }) || turn;
        }
      } catch { /* A native outage does not hide the retained original answer. */ }
    }
    return { ...view(row), ...(turn ? { answer: turn.replyText, evidence: turn.toolEvidence } : {}) };
  }
  async function complete(row, answer, evidence) {
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 16000) throw fail('Native answer is unavailable or exceeds the consultation budget.');
    await conversations.recordTurn({ ...query(row.sessionId), traceId: row.consultation.requestId,
      inputText: row.consultation.question, replyText: answer, toolEvidence: evidence, outcome: 'answered' },
    { sessionPatch: { 'consultation.state': 'completed' } });
  }
  async function launch(row) {
    try {
      const reply = await execute({ session: row, text: row.consultation.question, channel: 'text', history: [],
        instructions: 'The owner\'s assistant consults you. Use your installed native tools, scope and approval rules. Answer the complete request in its language. Never claim actions without receipts. Do not contact anyone unless the request explicitly authorizes it.',
        onStarted: async (sessionKey, runId) => {
          if (sessionKey !== row.consultation.sessionKey || !/^resp_[a-f0-9-]{36}$/.test(runId || '')) throw fail('Native consultation identity mismatch.');
          await conversations.updateSession({ ...query(row.sessionId), 'consultation.state': 'dispatching' },
            { $set: { 'consultation.state': 'running', 'consultation.runId': runId } });
        },
        onTerminalFailure: async receipt => {
          const current = await conversations.getSession(query(row.sessionId));
          if (!receipt || receipt.source !== 'openclaw/responses' || !/^resp_[a-f0-9-]{36}$/.test(receipt.runId || '')
            || receipt.sessionKey !== current.consultation.sessionKey || receipt.runId !== current.consultation.runId
            || !['response.failed', 'response.incomplete'].includes(receipt.event)
            || !['native_authentication_failed', 'native_response_failed', 'native_response_incomplete'].includes(receipt.reason)) return;
          // The native client already authenticated this terminal event. Keep
          // its exact identity without retaining private provider diagnostics.
          const failureReceipt = Object.fromEntries(['source', 'sessionKey', 'runId', 'event', 'reason'].map(key => [key, receipt[key]]));
          await conversations.updateSession({ ...query(row.sessionId), 'consultation.runId': receipt.runId,
            'consultation.state': { $in: ['dispatching', 'running', 'uncertain'] } },
          { $set: { 'consultation.state': 'failed', 'consultation.reason': receipt.reason, 'consultation.failureReceipt': failureReceipt } });
        } });
      const current = await conversations.getSession(query(row.sessionId));
      if (current.consultation.state === 'failed' || reply.sessionKey !== current.consultation.sessionKey
        || reply.runId !== current.consultation.runId || reply.interrupted) {
        throw fail('Native consultation did not return its exact result.');
      }
      await complete(current, reply.text, reply.tools);
    } catch {
      await conversations.updateSession({ ...query(row.sessionId), 'consultation.state': { $in: ['dispatching', 'running'] } },
        { $set: { 'consultation.state': 'uncertain', 'consultation.reason': 'native_result_not_proven' } });
    }
  }
  async function status(row) {
    if (row.consultation.state === 'failed' && (isHermes(row) || row.consultation.failureReceipt)) return view(row);
    if (row.consultation.state === 'completed') return result(row);
    if (pending.has(row.sessionId)) {
      let timer;
      try { await Promise.race([pending.get(row.sessionId), new Promise(resolve => { timer = setTimeout(resolve, 20000); })]); }
      finally { clearTimeout(timer); }
      row = await conversations.getSession(query(row.sessionId));
      return row.consultation.state === 'completed' ? result(row) : view(row);
    }
    if (isHermes(row)) {
      await hermes.observe(row);
      const current = await conversations.getSession(query(row.sessionId));
      return current.consultation.state === 'completed' ? result(current) : view(current);
    }
    // Read-only reconciliation; absence of a receipt is never proof of failure.
    try {
      let runId = row.consultation.runId;
      if (!runId) {
        const attempt = await observe({ operation: 'work_attempt', isolatedConsultation: true, sessionKey: row.consultation.sessionKey });
        if (attempt.sessionKey !== row.consultation.sessionKey || !/^resp_[a-f0-9-]{36}$/.test(attempt.runId || '')) return view(row);
        runId = attempt.runId;
        row = await conversations.updateSession(query(row.sessionId), { $set: { 'consultation.runId': runId } });
      }
      const receipt = await observe({ operation: 'turn', sessionKey: row.consultation.sessionKey, runId });
      if (receipt.authority !== 'openclaw.nestor' || receipt.run?.sessionKey !== row.consultation.sessionKey
        || receipt.run.runId !== runId) return view(row);
      if (receipt.run.status === 'completed' && receipt.answer?.runId === runId && receipt.answer.status === 'ready'
        && receipt.answerObservation === undefined) {
        await complete(row, receipt.answer.text, { authority: `openclaw/${row.agentId}`, runId,
          run: receipt.run, receipts: receipt.receipts || [], toolChecks: receipt.toolChecks || null });
        return result(await conversations.getSession(query(row.sessionId)));
      }
      if (receipt.run.status === 'failed') {
        row = await conversations.updateSession(query(row.sessionId), { $set: { 'consultation.state': 'failed' } });
      }
    } catch { /* Keep the original fence when native evidence is unavailable. */ }
    return view(row);
  }
  async function operate(input = {}, direct = null) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(input.requestId || '') || !['request', 'status'].includes(input.action)) throw fail('Use request/status with a stable UUID requestId.');
    const sessionId = hash(input.requestId.toLowerCase()).slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    let row = await conversations.getSession(query(sessionId));
    if (input.action === 'status') {
      if (!row || row.consultation.directId !== directKey(direct, row.agentId)) throw fail('No such consultation.', 'CONSULTATION_NOT_FOUND');
      return status(row);
    }
    if (typeof input.member !== 'string' || !/^[a-z][a-z0-9_-]{2,39}$/.test(input.member)
      || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 8000) throw fail('Choose an installed collaborator and a complete question of at most 8000 characters.');
    const question = input.question.trim();
    // Only server-side owner surfaces supply this second argument.
    // Native direct memory is scoped to one member, binding and owner chat.
    const directId = directKey(direct, input.member);
    if (!row) {
      const { runtime, profile, routeId, access } = selectRoute(env, input.member);
      if (direct && (!direct.sessionId || runtime !== 'hermes' || access !== 'read' || direct.routeId !== routeId)) throw fail('Unavailable private reader.');
      requireProtectedBackend(runtime, env);
      if (runtime === 'openclaw') {
        if (nativeInputOnly(runtime, env)) throw sourceTransferError();
        const catalog = await observe({ operation: 'agents' });
        if (!catalog.agents?.some(agent => agent.id === input.member && !agent.internal)) throw fail('The requested collaborator is not installed.', 'CONSULTATION_MEMBER_UNAVAILABLE');
      }
      const sessionKey = runtime === 'hermes' ? nativeKey({ agentId: input.member, sessionId, consultation: { directId } })
        : `agent:${input.member}:household:direct:${sessionId}`;
      row = await conversations.ensureSession({ ...query(sessionId),
        agentId: input.member, backend: runtime, modeId: 'standard', status: 'active', label: `Consultation: ${input.member}`,
        consultation: { requestId: input.requestId.toLowerCase(), question, state: 'received', sessionKey,
          runtime, profile, ...(directId && { directId }), ...(access && { access }), ...(routeId && { routeId }) } });
    }
    if (row.consultation.directId !== directId || row.agentId !== input.member || row.consultation.question !== question) throw fail('This requestId already belongs to another request.', 'CONSULTATION_ID_CONFLICT');
    const claimed = await conversations.updateSession({ ...query(sessionId), 'consultation.state': 'received' },
      { $set: { 'consultation.state': 'dispatching' } });
    if (!claimed) return status(await conversations.getSession(query(sessionId)));
    const work = (isHermes(claimed) ? hermes.launch(claimed) : launch(claimed))
      // A storage outage can also prevent recording uncertainty. The durable
      // dispatch fence remains authoritative for the next status read.
      .catch(() => {}).finally(() => pending.delete(sessionId));
    pending.set(sessionId, work);
    return view(claimed);
  }
  return { operate };
}
// Every new CloudX request reads the live budget first, whoever asks. Reading
// an existing request never passes here.
async function admitCloud(member) {
  if (member !== 'cloudx') return;
  const gate = await require('./mcpSkillBus').callTool({ name: 'get_escalation_recommendation', arguments: {} });
  if (gate.isError || gate.structuredContent?.escalation?.cloud_allowed !== true) {
    throw fail('Cloud delegation requires the live budget gate.', 'CLOUD_DELEGATION_NOT_ADMITTED');
  }
}
let installed;
module.exports = { createConsultations, admitCloud, operate: (input, direct) => (installed ||= createConsultations()).operate(input, direct) };
