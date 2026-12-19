'use strict';

const { createHash } = require('node:crypto');
const { createHermesRunTransport } = require('./conversations/hermesRunTransport');
const { isDeepStrictEqual } = require('node:util');
const { directHermesBody } = require('./conversations/protectedSources');
const { selectRoute } = require('./agentConsultationRoutes');

const scope = { packId: 'personal_operator', scopeId: 'personal' };
const open = { $in: ['dispatching', 'running', 'uncertain'] };
const nativeKey = row => row.consultation?.directId ? 'agentx:direct:' + row.agentId + ':' + row.consultation.directId
  : 'agentx:consult:' + row.agentId + ':' + row.sessionId;
const keyFor = row => createHash('sha256').update(row.sessionId + ':' + row.consultation.requestId).digest('hex');
const unavailable = () => new Error('The original Hermes consultation cannot be verified.');

// Project identifiers from the verified terminal receipt only. Neither the
// configured route nor a particular provider proves a fallback occurred.
function observedRuntime(receipt, token) {
  const { runtime } = receipt;
  const secrets = [token];
  for (const source of [receipt, runtime, runtime?.credentials, receipt.credentials]) {
    for (const [name, item] of Object.entries(source || {})) {
      if (/(?:token|api[_-]?key|secret|authorization|password)$/i.test(name) && typeof item === 'string' && item) {
        secrets.push(item.replace(/^Bearer +/i, ''));
      }
    }
  }
  const fields = {};
  for (const [field, pattern] of [
    ['provider', /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/],
    ['model', /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,149}$/]
  ]) {
    const value = runtime?.[field];
    if (typeof value === 'string' && pattern.test(value) && !value.includes('//')
      && !secrets.some(secret => value.includes(secret))
      && !/(?:^|[/:])(?:sk-|gh[pousr]_|github_pat_|hf_|AKIA|eyJ[^.]+[.])/i.test(value)) fields[field] = value;
  }
  return Object.keys(fields).length ? fields : null;
}

// One isolated native run per canonical consultation. Status can read the
// original receipt after a restart, but cannot accept, stop or replace a run.
function createHermesConsultations({ env, conversations, fetchImpl, recordUsage }) {
  const clients = new Map();
  const query = row => ({ ...scope, sessionId: row.sessionId, agentId: row.agentId,
    'consultation.routeId': row.consultation.routeId, 'consultation.requestId': row.consultation.requestId });
  function client(row, route = selectRoute(env, row.agentId)) {
    if (route.runtime !== 'hermes' || route.routeId !== row.consultation.routeId
      || row.consultation.profile !== route.profile || row.consultation.sessionKey !== nativeKey(row)) throw unavailable();
    if (clients.has(route.routeId)) return clients.get(route.routeId);
    const transport = createHermesRunTransport({
      config: route.config, fetchImpl,
      recordUsage: recordUsage || (receipt => require('./runtimeUsageService').ingestRuntimeUsage(receipt)),
      policy: {
        routingSource: 'hermes/' + route.member, sessionKey: nativeKey, observeOnlyOnError: true,
        accepts: session => session.consultation?.routeId === route.routeId && session.agentId === route.member,
        checkReplay(request, state) {
          if (request.session.hermesRuntime?.runId || state.key !== keyFor(request.session)
            || !isDeepStrictEqual(state.body, directHermesBody(request.session.consultation.question))) throw unavailable();
        },
        prepare({ session }) {
          if (session.hermesRuntime) throw unavailable();
          // This owner tool supplies its own question. Never project a Household
          // turn, its browser-only human marker, history, or extra instructions.
          return { body: directHermesBody(session.consultation.question) };
        }
      },
      async persist(sessionId, state, expected, session) {
        if (session.sessionId !== sessionId || state.sessionKey !== nativeKey(session)
          || state.key !== keyFor(session) || state.turnId !== session.consultation.requestId) throw unavailable();
        const basis = Object.fromEntries(Object.entries(expected).map(([key, value]) =>
          ['hermesRuntime.' + key, value === undefined ? { $exists: false } : value]));
        const fields = { hermesRuntime: state };
        if (state.state === 'running') {
          fields['consultation.state'] = 'running';
          fields['consultation.runId'] = state.runId;
        }
        const updated = await conversations.updateSession({ ...query(session), ...basis, 'consultation.state': open },
          { $set: fields });
        if (!updated) throw unavailable();
      }
    });
    clients.set(route.routeId, transport);
    return transport;
  }

  async function settle(row, token) {
    const state = row.hermesRuntime, receipt = state?.receipt;
    if (!state?.runId || state.runId !== row.consultation.runId || !/^run_[a-zA-Z0-9_-]+$/.test(state.runId)
      || state.sessionKey !== nativeKey(row) || state.sessionKey !== row.consultation.sessionKey
      || state.turnId !== row.consultation.requestId || state.key !== keyFor(row)) throw unavailable();
    if (!receipt || receipt.run_id !== state.runId || state.state !== receipt.status
      || receipt.status === 'completed' && (receipt.partial === true || receipt.completed === false)) throw unavailable();
    const conditions = { 'consultation.state': open, 'consultation.runId': state.runId, 'hermesRuntime.key': state.key,
      'hermesRuntime.state': state.state, 'hermesRuntime.runId': state.runId };
    const oversized = state.state === 'completed' && receipt.output?.length > 16000;
    if (['failed', 'cancelled', 'interrupted'].includes(state.state) || state.deliveryError || oversized) {
      const reason = state.deliveryError ? 'native_output_mismatch' : oversized ? 'native_output_too_large' : 'native_' + state.state;
      await conversations.updateSession({ ...query(row), ...conditions }, { $set: {
        'consultation.state': 'failed', 'consultation.reason': reason } });
      return;
    }
    if (state.state !== 'completed' || typeof receipt.output !== 'string' || !receipt.output.trim()) throw unavailable();
    const runtime = observedRuntime(receipt, token);
    await conversations.recordTurn({ sessionId: row.sessionId, ...scope, traceId: row.consultation.requestId,
      inputText: row.consultation.question, replyText: receipt.output, outcome: 'answered',
      model: runtime?.model, modelProvider: runtime?.provider, usage: receipt.usage,
      toolEvidence: { authority: 'hermes/' + row.agentId, profile: row.consultation.profile,
        sessionKey: state.sessionKey, runId: state.runId, ...(runtime && { runtime }), receipts: state.toolReceipts || [] } },
    { sessionConditions: conditions, sessionPatch: { 'consultation.state': 'completed', 'consultation.reason': null } });
  }

  async function observe(row) {
    try {
      if (!row.hermesRuntime?.runId || row.hermesRuntime.runId !== row.consultation.runId
        || row.hermesRuntime.key !== keyFor(row) || row.hermesRuntime.turnId !== row.consultation.requestId) throw unavailable();
      const route = selectRoute(env, row.agentId);
      const observed = await client(row, route).reconcile(row);
      if (['in_flight', 'unconfirmed'].includes(observed?.state)) return;
      await settle(row, route.config.token);
    } catch {
      await conversations.updateSession({ ...query(row), 'consultation.state': open },
        { $set: { 'consultation.state': 'uncertain', 'consultation.reason': 'native_result_not_proven' } });
    }
  }

  async function launch(row) {
    try {
      await client(row)({ session: row, text: row.consultation.question,
        turnId: row.consultation.requestId, signal: AbortSignal.timeout(180000) });
    } catch { /* Inspect the journal even on a terminal native failure. */ }
    const current = await conversations.getSession(query(row));
    if (current && open.$in.includes(current.consultation.state)) await observe(current);
  }
  return { launch, observe };
}
module.exports = { createHermesConsultations, nativeKey };
