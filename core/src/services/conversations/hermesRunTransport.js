'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createApprovals } = require('./hermesApprovals');
const { traceTool } = require('./hermesToolTrace');
const { hermesUsageReceipt } = require('../../../../shared/runtimeUsageReceipts.cjs');

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const MISMATCH = 'HERMES_OUTPUT_MISMATCH';
const fault = (message, code = 'HERMES_UNCONFIRMED', statusCode = 503) => Object.assign(new Error(message), { code, statusCode });
const provisional = receipt => receipt?.status === 'completed' && (receipt.partial === true || receipt.completed === false
  || typeof receipt.output !== 'string' || !receipt.output.trim());

// Only confirmed commentary and boundary whitespace can differ between a
// streamed prefix and the native receipt. An empty prefix is a valid match.
function matchingPrefix(text, streamed, interimEnd) {
  const canonical = text.trimStart();
  const matches = prefix => canonical.startsWith(prefix) || canonical.trimEnd() === prefix.trimEnd();
  let prefix = streamed.trimStart();
  if (interimEnd && !matches(prefix)) prefix = streamed.slice(interimEnd).trimStart();
  return matches(prefix) ? prefix : null;
}

// Only public assistant text and content-free lifecycle facts leave the native
// run stream. Reasoning, arguments and raw tool output are never spoken.
async function readEvents(body, consume, signal) {
  const decoder = new TextDecoder();
  let pending = '', frame = [];
  for await (const bytes of body) {
    signal?.throwIfAborted();
    pending += decoder.decode(bytes, { stream: true });
    if (pending.length > 2 * 1024 * 1024) throw fault('Hermes sent an oversized event.', 'HERMES_EVENT_INVALID');
    let boundary;
    while ((boundary = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, boundary).replace(/\r$/, ''); pending = pending.slice(boundary + 1);
      if (line.startsWith('data:')) frame.push(line.slice(5).trimStart());
      if (!line && frame.length) {
        const value = JSON.parse(frame.join('\n')); frame = [];
        if (await consume(value) === false) return;
      }
    }
  }
}

function createHermesRunTransport({ config, policy, fetchImpl = globalThis.fetch, persist, archive, recordUsage, pollMs = 150, stopMs = 20000 } = {}) {
  const active = new Map(); // Exact live transports only; durable running labels are insufficient.
  async function http(path, { method = 'GET', body, key, sessionKey, signal } = {}) {
    if (!config) throw fault('Hermes is not configured.', 'HERMES_NOT_CONFIGURED');
    const response = await fetchImpl(config.url + path, { method, redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}), ...(sessionKey ? { 'X-Hermes-Session-Key': sessionKey } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      await response.body?.cancel?.();
      throw fault('Hermes could not confirm the request. Its native identity was retained.', 'HERMES_HTTP_' + response.status, response.status === 401 ? 503 : 502);
    }
    return response;
  }
  const json = async (path, options) => (await http(path, options)).json();
  const pathFor = state => '/v1/runs/' + encodeURIComponent(state.runId);
  async function save(request, state) {
    if (!persist) throw fault('Hermes requires durable conversation state.', 'HERMES_JOURNAL_REQUIRED');
    const previous = request.session.hermesRuntime;
    const expected = { key: previous?.key, runId: previous?.runId, state: previous?.state };
    // A provisional and a final answer can share the same run and state.
    // Fence a late status read against the receipt it was meant to refresh.
    if (provisional(previous?.receipt)) {
      expected.settledAt = previous.settledAt;
      if (previous.receipt.partial === true) expected['receipt.partial'] = true;
      if (previous.receipt.completed === false) expected['receipt.completed'] = false;
    }
    await persist(request.session.sessionId, state, expected, request.session);
    request.session.hermesRuntime = state;
    return state;
  }
  async function accept(request, state, signal, acceptedRun) {
    policy.checkReplay(request, state);
    // Native terminal idempotency records expire. A stale lost acceptance may
    // only be reconciled by its native owner, never re-admitted after retention.
    if (!Number.isFinite(Date.parse(state.startedAt)) || Date.now() - Date.parse(state.startedAt) > 15 * 60000) {
      throw fault('The lost Hermes acceptance is too old to replay safely. Native reconciliation is required.');
    }
    const accepted = await json('/v1/runs', { method: 'POST', body: state.body,
      key: state.key, sessionKey: state.sessionKey, signal });
    if (!/^run_[a-zA-Z0-9_-]+$/.test(accepted.run_id || '')) throw fault('Hermes did not return a native run identity.');
    acceptedRun?.(accepted);
    return save(request, { ...state, runId: accepted.run_id, state: 'running' });
  }
  async function status(state, signal) {
    const observed = await json(pathFor(state), { signal, sessionKey: state.sessionKey });
    if (observed.run_id && observed.run_id !== state.runId) throw fault('Hermes returned another run identity.', 'HERMES_RUN_MISMATCH');
    return observed;
  }
  async function terminal(request, state, observed, notify = true, delivery) {
    if (!TERMINAL.has(observed.status)) throw fault('The previous Hermes turn has not finished.');
    const { body, ...receipt } = state;
    const completed = { ...receipt, state: observed.status, receipt: observed, settledAt: new Date().toISOString() };
    // Persist the delivery verdict with the native receipt, before a duplicate
    // request or a restart can mistake a divergent result for a clean reply.
    if (delivery && observed.status === 'completed' && typeof observed.output === 'string'
        && matchingPrefix(observed.output, delivery.streamed, delivery.interimEnd) === null) {
      if (await policy.confirmVoiceDelivery?.(http, state, observed, delivery.streamed)) {
        completed.deliveryProof = 'native_voice_turn';
      } else {
        completed.deliveryError = MISMATCH;
        if (state.channel === 'voice') completed.deliveryComparison =
          require('./hermesVoiceDelivery').compareChannels(delivery, observed.output);
      }
    }
    if (state.ecosystemNarration && delivery?.receipts?.length && !completed.deliveryError && policy.verifiedCounts) {
      const facts = await policy.verifiedCounts(http, { ...state, toolReceipts: delivery.receipts }, observed, request.signal);
      if (facts) completed.ecosystemCounts = facts;
    }
    const usage = recordUsage && hermesUsageReceipt(completed, config.url);
    if (usage) completed.pendingUsage = [...(completed.pendingUsage || []), usage];
    await save(request, completed);
    await account(request, request.session.hermesRuntime);
    if (notify) request.onSettled?.();
    return observed;
  }
  async function account(request, state) {
    if (!recordUsage || !state.pendingUsage?.length) return;
    const pendingUsage = [];
    for (const receipt of state.pendingUsage) {
      try { await recordUsage(receipt); } catch { pendingUsage.push(receipt); }
    }
    // Only acknowledged entries leave this content-free outbox. A lost reply
    // or an unavailable database keeps the original payload across later runs.
    if (pendingUsage.length !== state.pendingUsage.length) {
      try { await save(request, { ...state, pendingUsage }); } catch { /* the old durable outbox is safe to replay */ }
    }
  }
  async function stop(request, state, delivery) {
    const signal = AbortSignal.timeout(stopMs);
    // Reconcile exactly the saved idempotency key after a lost acceptance.
    if (!state.runId) state = await accept(request, state, signal);
    let observed = await status(state, signal);
    if (!TERMINAL.has(observed.status)) {
      try { await json(pathFor(state) + '/stop', { method: 'POST', body: {}, sessionKey: state.sessionKey, signal }); }
      catch (error) {
        // A lost stop response is not proof of termination. A fresh, read-only
        // observation can confirm the original run; never send a second stop.
        const observed = await status(state, AbortSignal.timeout(stopMs));
        if (TERMINAL.has(observed.status)) return terminal(request, state, observed, true, delivery);
        throw error;
      }
      do { await delay(pollMs, undefined, { signal }); observed = await status(state, signal); }
      while (!TERMINAL.has(observed.status));
    }
    return terminal(request, state, observed, true, delivery);
  }
  const run = async request => {
    const prepared = policy.prepare(request);
    request.signal?.throwIfAborted();
    const key = createHash('sha256').update(request.session.sessionId + ':' + (request.turnId || randomUUID())).digest('hex');
    const previous = request.session.hermesRuntime;
    if (previous && (!TERMINAL.has(previous.state) || (previous.runId && provisional(previous.receipt)))) {
      // A restart or lost response never authorizes a second native turn.
      const reconcileSignal = AbortSignal.timeout(stopMs);
      const known = previous.runId ? previous : await accept(request, previous, reconcileSignal);
      const observed = await status(known, reconcileSignal);
      if (TERMINAL.has(observed.status) && observed.run_id !== known.runId) throw fault('Hermes did not confirm the original run identity.');
      await terminal(request, known, observed, false);
    }
    const sessionKey = policy.sessionKey(request.session, request.turnId);
    // Core's native request clock starts after the journal fence. Replaying a
    // receipt or reconciling an earlier acceptance cannot create fresh marks.
    let requestedAt, phases;
    let interimEnd = 0;
    function publishDelta(delta, streamed) {
      // Keep a confirmed commentary phase separate in the transcript and speech.
      if (delta && interimEnd && streamed.length === interimEnd && !/\s$/.test(streamed) && !/^\s/.test(delta)) {
        delta = '\n\n' + delta;
      }
      request.onDelta?.(delta);
    }
    function result(observed, state, streamed = '', receipts = state.toolReceipts || []) {
      if (observed.status !== 'completed' || observed.completed === false || observed.partial === true) {
        throw fault('Hermes did not complete this turn. Its native result was retained.', 'HERMES_RUN_' + observed.status.toUpperCase());
      }
      const text = typeof observed.output === 'string' ? observed.output : streamed;
      // The terminal receipt is authoritative after a disconnected/truncated
      // stream. Feed the missing suffix through the same show/speech parser;
      // returning text alone leaves its already-open display block incomplete.
      const canonical = text.trimStart();
      const prefix = streamed && state.deliveryProof === 'native_voice_turn' ? canonical : matchingPrefix(text, streamed, interimEnd);
      if (state.deliveryError === MISMATCH || prefix === null) {
        throw fault('Hermes returned a final answer inconsistent with its stream. Its receipt was retained.', MISMATCH);
      }
      const suffix = streamed ? canonical.slice(prefix.length) : text;
      if (suffix) publishDelta(suffix, streamed);
      const runtime = observed.runtime || {};
      const generatedAt = request.providerTiming?.firstOutputAt;
      if (phases && generatedAt >= requestedAt) phases.generating = generatedAt - requestedAt;
      return { backend: 'hermes', text, sessionKey, ...(state.ecosystemCounts && { ecosystemCounts: state.ecosystemCounts }),
        metadata: { model: runtime.model || '', provider: runtime.provider || '', routingSource: policy.routingSource, runId: state.runId,
          // A custom provider can be the configured primary. A served pair alone cannot prove a fallback.
          usage: observed.usage || {}, ...(phases && { phases }) },
        tools: { status: 'observed', authority: 'hermes', runId: state.runId, sessionKey, receipts } };
    }
    // A duplicate browser identity must never rebuild a different native body.
    // Its exact terminal receipt survives even when history/selected notes changed.
    if (request.session.hermesRuntime?.key === key && TERMINAL.has(request.session.hermesRuntime.state)) {
      await account(request, request.session.hermesRuntime);
      request.onSettled?.();
      return result(request.session.hermesRuntime.receipt || { status: request.session.hermesRuntime.state }, request.session.hermesRuntime);
    }
    const prior = request.session.hermesRuntime;
    if (TERMINAL.has(prior?.receipt?.status)) {
      await account(request, prior);
      if (!archive && prior.receipt.status === 'completed') throw fault('The previous Hermes reply must be saved in the conversation before continuing.');
      await archive?.(request.session, prior);
    }
    if ((request.session.hermesRuntime?.pendingUsage?.length || 0) >= 1000) throw fault('Hermes usage receipts need reconciliation before another run.', 'HERMES_USAGE_BACKLOG');
    let state = await save(request, { key, sessionKey, ...prepared, turnId: request.turnId, requestText: request.text,
      ...(request.ecosystemNarration && { ecosystemNarration: request.ecosystemNarration }),
      channel: request.channel || 'text', state: 'dispatching', startedAt: new Date().toISOString(),
      pendingUsage: request.session.hermesRuntime?.pendingUsage || [] });
    let settled = false, streamed = '';
    const receipts = [];
    let deliveryReceipts;
    // Only a live conversation that can display the request may answer it.
    const approvals = policy.interactiveApprovals?.(request) ? createApprovals({
      submit: body => json(pathFor(state) + '/approval', { method: 'POST', body, sessionKey, signal: AbortSignal.timeout(stopMs) }),
      onActivity: activity => request.onActivity(activity)
    }) : null;
    try {
      requestedAt = Date.now();
      state = await accept(request, state, request.signal, accepted => {
        phases = { accepted: Date.now() - requestedAt };
        if (policy.deliverTools && !accepted.replayed) deliveryReceipts = [];
      });
      await request.onStarted?.(sessionKey, state.runId);
      request.onActivity?.({ kind: 'processing', agentId: 'hermes' });
      const response = await http(pathFor(state) + '/events', { signal: request.signal, sessionKey });
      await readEvents(response.body, async event => {
        if (event.run_id && event.run_id !== state.runId) throw fault('Hermes returned an event for another run.');
        const type = event.event || event.type;
        state = traceTool(state, policy.routingSource, event);
        if (type === 'message.delta' && typeof event.delta === 'string') {
          if (phases.firstDelta == null && request.onDelta && event.delta.trim()) phases.firstDelta = Date.now() - requestedAt;
          publishDelta(event.delta, streamed);
          streamed += event.delta;
        }
        // Hermes identifies public commentary after streaming its deltas. Only
        // an exact phase acknowledgment can exclude them from the final prefix.
        if (type === 'message.interim' && event.run_id === state.runId && typeof event.text === 'string' && event.text.trim()) {
          const phase = streamed.slice(interimEnd).trim();
          const confirmed = event.already_streamed === true && event.text.trim() === phase;
          const voice = request.channel === 'voice';
          const standalone = voice && event.already_streamed === false && !phase;
          if (standalone) {
            const commentary = event.text.trim() + '\n\n';
            streamed += commentary;
            request.onDelta?.(commentary);
          }
          if (confirmed || standalone) {
            // Hermes can identify already-streamed commentary retroactively.
            delete phases.firstDelta;
            interimEnd = streamed.length;
            if (voice) request.onActivity?.({ kind: 'interim', agentId: 'hermes' });
          }
        }
        if (type === 'tool.started') request.onActivity?.({ kind: 'tool', agentId: 'hermes', tool: String(event.tool || '').slice(0, 120) });
        if (type === 'tool.completed') request.onActivity?.({ kind: 'tool_result', agentId: 'hermes',
          tool: String(event.tool || '').slice(0, 120), status: event.error ? 'failed' : 'completed' });
        if (type === 'tool.failed' || type === 'tool.denied' || type === 'tool.completed' && event.is_error) deliveryReceipts = undefined;
        if (type === 'tool.completed') {
          receipts.push({ tool: String(event.tool || '').slice(0, 120),
            status: event.error ? 'failed' : 'completed', runId: state.runId, authority: 'hermes' });
          // Some native streams include a pairing id. Match it in memory
          // without publishing it or adding it to durable activity records.
          deliveryReceipts?.push({ ...receipts.at(-1), runId: event.run_id, callId: event.tool_call_id });
          // Retain content-free evidence before consuming another event. A
          // restart must not turn a known retrieval into an empty receipt list.
          state = await save(request, { ...state, toolReceipts: [...receipts] });
        }
        if (type === 'approval.settled' || type === 'approval.responded') approvals?.settled(event);
        if ((type === 'approval.required' || type === 'approval.request') && !approvals?.receive(event)) throw fault('Hermes needs approval in its native console.', 'HERMES_APPROVAL_REQUIRED');
        if (type === 'replay.truncated') throw fault('Hermes cannot replay this complete response.', 'HERMES_REPLAY_TRUNCATED');
        // A terminal event ends this subscription even if an intermediary
        // keeps the HTTP stream open. Status still supplies the native receipt.
        if (['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted'].includes(type)) return false;
      }, request.signal);
      approvals?.close();
      const observed = await status(state, request.signal);
      await terminal(request, state, observed, true, { streamed, interimEnd, receipts: deliveryReceipts }); settled = true;
      const delivered = result(observed, request.session.hermesRuntime, streamed, receipts);
      // Only a newly observed, successful run can deliver an interactive result.
      // Neither replay nor stop/recovery can issue the action again.
      if (deliveryReceipts?.length) await policy.deliverTools(http, request, { ...state, toolReceipts: deliveryReceipts }, observed, delivered);
      return delivered;
    } catch (error) {
      approvals?.close();
      // Background consultations have a durable status reader. A transport
      // failure alone cannot authorize a second acceptance or a stop.
      if (!settled && policy.observeOnlyOnError) throw error;
      if (!settled) {
        let observed;
        try { observed = await stop(request, request.session.hermesRuntime || state, { streamed, interimEnd }); }
        catch (reconciliationError) {
          const unconfirmed = fault('L’arrêt de Hermes n’est pas encore confirmé. La demande est conservée; la conversation attend sa réconciliation native.');
          // Content-free diagnostics survive the generic user-facing message.
          // Never log the request, context, tool arguments or bearer token.
          unconfirmed.detail = { runId: (request.session.hermesRuntime || state).runId || null,
            transportCode: error.code || error.name || 'Error',
            reconciliationCode: reconciliationError.code || reconciliationError.name || 'Error' };
          throw unconfirmed;
        }
        if (!request.signal?.aborted && observed.status === 'completed') return result(observed, request.session.hermesRuntime, streamed, receipts);
      }
      throw error;
    }
  };
  const transport = async request => {
    const id = request.session?.sessionId;
    if (active.has(id)) throw fault('Cette exécution Hermes est encore active; sa demande est conservée.', 'HERMES_TURN_ACTIVE', 409);
    active.set(id, request);
    try { return await run(request); }
    finally { if (active.get(id) === request) active.delete(id); }
  };
  // The resident may still own work between generations. Never forward the
  // health document, its platform details or another session's run identity.
  transport.hasActiveRuns = async signal => {
    const health = await json('/health/detailed', { signal });
    const count = health?.api_server?.active_runs;
    return health?.platform === 'hermes-agent' && Number.isSafeInteger(count) && count > 0;
  };
  // /v1/models advertises the assistant name. The native picker reports the configured model.
  transport.configuredProfile = async signal => {
    const profile = await json('/api/model/options', { signal });
    const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_./:+-]{0,199}$/i.test(value.trim())
      && !value.includes('://') ? value.trim() : '';
    return { model: identifier(profile.model), provider: identifier(profile.provider) };
  };
  transport.configuredModel = async signal => (await transport.configuredProfile(signal)).model;
  transport.occupation = async request => {
    if (!policy.accepts(request.session, request.pack)) return null;
    const current = active.get(request.session.sessionId), saved = request.session.hermesRuntime;
    if (current?.reconciling) return { state: 'unknown' };
    const state = current?.session.hermesRuntime || saved;
    if (!state || TERMINAL.has(state.state)) return null;
    const unknown = { state: 'unknown' };
    const key = createHash('sha256').update(request.session.sessionId + ':' + request.turnId).digest('hex');
    if (!state.runId || state.key === key) return unknown;
    let observed;
    try { observed = await status(state, AbortSignal.timeout(3000)); } catch { return unknown; }
    if (TERMINAL.has(observed.status)) return current ? unknown : null;
    if (!current || state.state !== 'running' || observed.status !== 'running' || observed.run_id !== state.runId
        || state.sessionKey !== policy.sessionKey(request.session, state.turnId)
        || saved?.runId !== state.runId || saved.key !== state.key) return unknown;
    return { state: 'running', authority: 'hermes', runId: state.runId, sessionKey: state.sessionKey, turnId: state.turnId };
  };
  transport.reconcile = async session => {
    if (!policy.accepts(session)) return null;
    if (active.has(session.sessionId)) return { state: 'in_flight' };
    const reader = { session, reconciling: true };
    active.set(session.sessionId, reader);
    try {
      const state = session.hermesRuntime;
      if (!state) return null;
      if (!state.runId || state.sessionKey !== policy.sessionKey(session, state.turnId)) return { state: 'unknown' };
      const request = { session };
      // Failures need no answer text. A provisional success still needs an
      // authoritative read, even when its first fragment was non-empty.
      if (!TERMINAL.has(state.state) || state.receipt?.run_id !== state.runId
          || state.receipt.status !== state.state || provisional(state.receipt)) {
        const observed = await status(state, AbortSignal.timeout(3000));
        if (observed.run_id !== state.runId) return { state: 'unknown' };
        if (!TERMINAL.has(observed.status)) return { state: 'unconfirmed' };
        if (provisional(state.receipt) && provisional(observed)) return { state: 'unconfirmed' };
        await terminal(request, state, observed, false);
      }
      const received = session.hermesRuntime;
      if (provisional(received.receipt)) return { state: 'unconfirmed' };
      const archived = await archive?.(session, received);
      if (archived?.state) return { state: archived.state };
      if (received.deliveryError === MISMATCH) return { state: 'failed' };
      return { state: received.state };
    } finally { if (active.get(session.sessionId) === reader) active.delete(session.sessionId); }
  };
  return transport;
}

module.exports = { createHermesRunTransport, readEvents, fault };
