'use strict';

// OpenCode session transport for the Household conversation lane.
//
// It talks to an `opencode serve` HTTP API (Basic auth, JSON) rather than to
// OpenClaw's Responses stream. The shape mirrors hermesTransport.js: a small
// state machine persisted on the session so a restart or a lost response never
// authorizes a second native turn.
//
// OpenCode keeps its own session history, so Core does not replay it: each turn
// posts the user text and reads back the assistant message the server produced.

const { setTimeout: pause } = require('node:timers/promises');
const { createHash, randomUUID } = require('node:crypto');
const { resolveGatewayTarget } = require('../../../integrations/runtime-bridges/llm-gateway/model-catalog');
const { modelChoices, selectModel, modelKey, modelUnavailable } = require('./opencodeModels');
const { requireProtectedBackend, sourceTransferError } = require('./protectedSources');

const fault = (message, code = 'OPENCODE_UNCONFIRMED', statusCode = 503) =>
  Object.assign(new Error(message), { code, statusCode });

// Configuration is env-gated, never inferred: without both values the lane is
// simply unavailable and conversationBackend() falls back to the others.
function configuration(env) {
  if (!env.HOUSEHOLD_OPENCODE_URL || !env.HOUSEHOLD_OPENCODE_PASSWORD) return null;
  const url = new URL(env.HOUSEHOLD_OPENCODE_URL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw fault('OpenCode needs a server-configured HTTP endpoint.', 'OPENCODE_CONFIG_INVALID');
  }
  return { url: url.href.replace(/\/$/, ''), password: env.HOUSEHOLD_OPENCODE_PASSWORD };
}

function configuredOpenCode(env = process.env) { return Boolean(configuration(env)); }

// OpenCode authenticates the serve API with HTTP Basic: any username, the
// server-generated password as the secret.
function basicHeader(password) {
  return 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
}

// The serve API returns { data: [...] } envelopes; unwrap them once here so the
// rest of the transport deals in plain arrays.
function unwrap(payload) {
  if (payload && typeof payload === 'object' && Array.isArray(payload.data)) return payload.data;
  return Array.isArray(payload) ? payload : [];
}

// Assistant rows are typed `assistant` and carry their text in content[].text.
// Reasoning, tool calls and raw arguments are never spoken or stored as reply.
function assistantText(messages) {
  const rows = unwrap(messages);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if ((row.type || row.role) !== 'assistant') continue;
    const parts = Array.isArray(row.content) ? row.content : (Array.isArray(row.parts) ? row.parts : []);
    const text = parts.filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('').trim();
    if (text) return text;
  }
  return '';
}

function nativeMessageId(sessionId, turnId) {
  return 'msg_' + createHash('sha256').update(sessionId + '/' + turnId).digest('hex').slice(0, 24);
}

function nativeTitle(session) {
  return 'Nestor · ' + (session.label || 'Conversation') + ' · ' + session.sessionId.slice(-8);
}

function createOpenCodeTransport({ env = process.env, fetchImpl = globalThis.fetch, routing, persist, archive, pollMs = 250, timeoutMs = 120000 } = {}) {
  const config = configuration(env);

  async function http(path, { method = 'GET', body, signal } = {}) {
    if (!config) throw fault('OpenCode is not configured.', 'OPENCODE_NOT_CONFIGURED');
    const response = await fetchImpl(config.url + path, {
      method,
      redirect: 'error',
      signal: signal || AbortSignal.timeout(timeoutMs),
      headers: { Authorization: basicHeader(config.password), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* Preserve the authoritative HTTP status. */ }
      throw fault('OpenCode could not confirm the request. Its native identity was retained.',
        'OPENCODE_HTTP_' + response.status, response.status === 401 ? 503 : 502);
    }
    return response;
  }

  const getMessages = async (sessionId, signal) =>
    unwrap(await (await http(`/api/session/${encodeURIComponent(sessionId)}/message`, { signal })).json());

  async function save(request, state) {
    if (!persist) throw fault('OpenCode requires durable conversation state.', 'OPENCODE_JOURNAL_REQUIRED');
    const previous = request.session.openCodeRuntime;
    await persist(request.session.sessionId, state, {
      key: previous?.key, sessionId: previous?.sessionId, state: previous?.state, turnId: previous?.turnId,
    }, request);
    request.session.openCodeRuntime = state;
    return state;
  }

  // Create the OpenCode session once, then reuse it for every turn of this
  // Household conversation. A created id is durable: never create a second.
  async function ensureSession(request, state) {
    const { session, signal } = request;
    const selected = selectModel(env, session.openCodeModel || session.openCodeRuntime?.model);
    const split = selected.indexOf('/');
    const model = { providerID: selected.slice(0, split), id: selected.slice(split + 1) };
    // The native create API accepts an idempotency key as the session ID.
    const nativeId = state.sessionId || 'ses_' + createHash('sha256').update(session.sessionId).digest('hex').slice(0, 24);
    const path = '/api/session/' + encodeURIComponent(nativeId);
    const options = state.sessionId ? null : {
      id: nativeId, model, title: nativeTitle(session),
    };
    const getNative = async () => (await (await http(path, { signal })).json()).data;
    let native = state.sessionId ? await getNative() : null;
    const choices = await catalog(signal, native?.location?.directory);
    if (!choices.models.some(item => item.key === selected && item.available)) throw modelUnavailable(selected);
    if (!native) {
      const payload = await (await http('/api/session', { method: 'POST', body: options, signal })).json();
      native = Array.isArray(payload.data) ? payload.data[0] : payload.data;
      if (native?.id === nativeId && !native.model) native = await getNative();
    }
    if (native?.id !== nativeId) throw fault('OpenCode n’a pas confirmé l’identité de la session.');
    // Older Household threads did not pin a model. Migrate the same native thread once.
    if (state.sessionId && !session.openCodeModel && !state.model && modelKey(native.model) !== selected) {
      await http(path + '/model', { method: 'POST', body: { model }, signal });
      native = await getNative();
    }
    if (modelKey(native.model) !== selected) {
      throw fault('Le modèle de cette session OpenCode a changé. Rétablissez ' + selected + ' dans OpenCode pour reprendre ce fil.', 'OPENCODE_MODEL_CHANGED', 409);
    }
    return { ...state, sessionId: nativeId, model: selected };
  }

  async function catalog(signal, directory) {
    requireProtectedBackend('opencode', env);
    const keys = modelChoices(env);
    const query = directory ? '?' + new URLSearchParams({ 'location[directory]': directory }) : '';
    let rows;
    try { rows = unwrap(await (await http('/api/model' + query, { signal })).json()); }
    catch (error) {
      if (signal?.aborted) throw error;
      throw fault('Catalogue OpenCode indisponible. Vérifiez le serveur puis réessayez.', 'OPENCODE_CATALOG_UNAVAILABLE');
    }
    let snapshot;
    if (keys.some(key => /^agentx-(primary|host\/).*@/.test(key.slice(key.indexOf('/') + 1)))) {
      try { snapshot = await routing.getEffectiveSnapshot({ includeCatalog: false, includeArtifactIdentity: true, signal }); }
      catch { /* Keep the configured entries visible as unavailable. */ }
    }
    return { defaultModel: keys[0] || null, models: keys.map(key => {
      const row = rows.find(item => modelKey(item) === key && item.enabled === true);
      let available = Boolean(row);
      if (row && /^agentx-(primary|host\/).*@/.test(row.id)) {
        try { available = Boolean(snapshot && resolveGatewayTarget(snapshot, row.id)); }
        catch { available = false; }
      }
      return { key, label: row?.name || key, available };
    }) };
  }

  // Post the turn, then poll the message list until the assistant answers or the
  // bounded wait expires. OpenCode has no per-run status endpoint, so the message
  // list is the observed state: rows created after `before` are this turn's.
  async function post(request, state, signal) {
    requireProtectedBackend('opencode', env);
    const ready = await ensureSession(request, state);
    // The native API returns a newest-first page. Its length can stay constant across turns.
    const before = new Set((await getMessages(ready.sessionId, signal)).map(row => row.id));
    const messageId = nativeMessageId(ready.sessionId, request.turnId || randomUUID());
    signal.throwIfAborted();
    // Household saves the pending transcript slot and this dispatch fence in
    // one conditional write. A second writer never owns the same prompt.
    const running = await save(request, { ...ready, state: 'running', turnId: request.turnId,
      inputSha256: digest(request.text), messageId, before: [...before] });
    try {
      await http(`/api/session/${encodeURIComponent(ready.sessionId)}/prompt`, {
        method: 'POST', body: { id: messageId, text: request.text }, signal,
      });
    } catch (error) {
      // Only an explicit validation rejection from the prompt endpoint proves
      // that no native work started. Timeouts and transport errors stay fenced.
      if (error.code === 'OPENCODE_HTTP_422') {
        const failed = await save(request, { ...running, state: 'failed', failure: error.code });
        await archive?.(request.session, failed);
      }
      throw error;
    }
    for (;;) {
      signal.throwIfAborted();
      const settled = await settle(request, running, signal);
      if (settled) return settled;
      await pause(pollMs, undefined, { signal });
    }
  }

  async function settle(request, state, signal) {
    const rows = await getMessages(state.sessionId, signal);
    const answer = turnAnswer(rows, state);
    if (!answer) return null;
    if (answer.error || answer.finish === 'error' || state.model && modelKey(answer.model) !== state.model) {
      const failed = await save(request, { ...state, state: 'failed', failure: 'OPENCODE_MODEL_FAILED' });
      await archive?.(request.session, failed);
      throw fault('OpenCode n’a pas confirmé de réponse avec ' + (state.model || 'le modèle choisi') + '. Vérifiez sa disponibilité puis réessayez.', 'OPENCODE_MODEL_FAILED');
    }
    const text = assistantText([answer]);
    if (!text) return null;
    return save(request, { ...state, state: 'completed', replyText: text, settledAt: new Date().toISOString() });
  }

  const digest = text => createHash('sha256').update(text).digest('hex');
  async function bounded(request, action) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    try {
      signal.throwIfAborted();
      return await action({ ...request, signal });
    } catch (error) {
      if (signal.aborted && signal.reason === deadline.reason) {
        throw fault('OpenCode did not complete within the bounded wait. Check the saved turn before continuing.', 'OPENCODE_TURN_TIMEOUT');
      }
      if (signal.aborted) throw signal.reason;
      throw error;
    }
  }

  async function recover(request) {
    const previous = request.session.openCodeRuntime;
    if (!previous) return null;
    let state = previous;
    if (state.state === 'running') {
      if (!state.sessionId || !state.messageId || !Array.isArray(state.before)) return null;
      state = await settle(request, state, request.signal);
    }
    // A process can stop between either durable write. Repeat the conditional
    // publication before allowing a different turn to replace this journal.
    if (state && ['completed', 'failed'].includes(state.state)) await archive?.(request.session, state);
    return state;
  }

  const run = input => bounded(input, async request => {
    requireProtectedBackend('opencode', env);
    if (request.session?.packId && request.session.packId !== 'personal_operator') {
      throw fault('OpenCode is available only in the personal conversation.', 'OPENCODE_PERSONAL_ONLY', 403);
    }
    const previous = request.session.openCodeRuntime;
    if (previous?.turnId && previous.turnId === request.turnId &&
        (previous.inputSha256 && previous.inputSha256 !== digest(request.text) || request.attachments?.length)) {
      throw fault('This turn identity belongs to another request.', 'CONVERSATION_TURN_CONFLICT', 409);
    }
    if (request.attachments?.length || request.applicationEvent) throw sourceTransferError();
    const existing = await recover(request);
    if (previous?.state === 'running' && !existing) {
      throw fault('The previous OpenCode turn has not finished. Check the original turn in OpenCode.', 'OPENCODE_TURN_RUNNING', 409);
    }
    const same = existing?.turnId && existing.turnId === request.turnId;
    if (same && existing.state === 'failed') throw fault('This turn was rejected.', existing.failure || 'OPENCODE_MODEL_FAILED');
    const settled = same && existing.state === 'completed'
      ? existing : await post(request, { key: request.turnId || null, sessionId: previous?.sessionId || null, model: previous?.model }, request.signal);
    const text = settled.replyText || '';
    request.onDelta?.(text);
    return {
      text,
      sessionKey: 'opencode:personal:' + request.session.sessionId,
      runId: settled.sessionId,
      metadata: { model: settled.model, provider: 'opencode', routingSource: 'opencode', runId: settled.sessionId },
      continuity: { status: 'ready', source: 'opencode', sessionKey: 'opencode:personal:' + request.session.sessionId },
      tools: { authority: 'opencode', status: 'observed', receipts: [], runId: settled.sessionId },
      backend: 'opencode',
    };
  });

  return Object.assign(run, {
    configured: Boolean(config), catalog,
    async desktopHistory(session, revision, loadTurns) {
      requireProtectedBackend('opencode', env);
      const id = session.openCodeRuntime?.sessionId;
      if (!id || session.ephemeral || session.backend !== 'opencode' || session.packId !== 'personal_operator') return null;
      const signal = AbortSignal.timeout(8000);
      const page = async query => {
        const response = await http('/api/session/' + encodeURIComponent(id) + '/message?' + new URLSearchParams(query), { signal });
        const body = await response.json();
        if (!Array.isArray(body?.data)) throw fault('Invalid OpenCode history.');
        return body;
      };
      return require('./opencodeHistory').readHistory({ id, revision, page, loadTurns, nativeMessageId, assistantText });
    },
    // Native reads only. Publish by the original identity, never by recency.
    reconcile: (session, signal) => bounded({ session, signal }, async request => {
      requireProtectedBackend('opencode', env);
      const state = await recover(request);
      return { state: state?.state || 'unknown', settled: state?.state === 'completed' };
    }),
  });
}

// The native list is newest first. Desktop may add other turns to this same thread.
function turnAnswer(rows, state) {
  const before = new Set(state.before);
  let candidates = rows.filter(row => row.id && !before.has(row.id));
  if (state.messageId) {
    const index = candidates.findIndex(row => row.id === state.messageId && row.type === 'user');
    if (index < 0) return null;
    candidates = candidates.slice(0, index).reverse();
    const nextUser = candidates.findIndex(row => row.type === 'user');
    if (nextUser >= 0) candidates = candidates.slice(0, nextUser);
  }
  return candidates.find(row => row.type === 'assistant' && (row.finish === 'stop' || row.finish === 'error' || row.error));
}

module.exports = { configuration, configuredOpenCode, createOpenCodeTransport, assistantText, basicHeader, unwrap, nativeTitle };
