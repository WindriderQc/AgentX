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

const { requireProtectedBackend, nativeInputOnly, nativeUserText, sourceTransferError } = require('./protectedSources');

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

function createOpenCodeTransport({ env = process.env, fetchImpl = globalThis.fetch, persist, pollMs = 250, timeoutMs = 120000 } = {}) {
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
      await response.body?.cancel?.();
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
      key: previous?.key, sessionId: previous?.sessionId, state: previous?.state,
    });
    request.session.openCodeRuntime = state;
    return state;
  }

  // Create the OpenCode session once, then reuse it for every turn of this
  // Household conversation. A created id is durable: never create a second.
  async function ensureSession(request, state) {
    if (state.sessionId) return state;
    const payload = await (await http('/api/session', { method: 'POST', body: {}, signal: request.signal })).json();
    const created = payload?.data ?? payload;
    const sessionId = (Array.isArray(created) ? created[0] : created)?.id;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw fault('OpenCode did not return a native session identity.', 'OPENCODE_SESSION_MISSING');
    }
    return save(request, { ...state, sessionId, state: 'idle' });
  }

  // Post the turn, then poll the message list until the assistant answers or the
  // bounded wait expires. OpenCode has no per-run status endpoint, so the message
  // list is the observed state: rows created after `before` are this turn's.
  async function post(request, state, signal) {
    requireProtectedBackend('opencode', env);
    if (nativeInputOnly('opencode', env)) {
      nativeUserText(request); // throws for attachments, application events, bad channels
      if (request.attachments?.length || request.applicationEvent) throw sourceTransferError();
    }
    const ready = await ensureSession(request, state);
    // The native API returns a newest-first page. Its length can stay constant across turns.
    const before = new Set((await getMessages(ready.sessionId, signal)).map(row => row.id));
    await save(request, { ...ready, state: 'running', turnId: request.turnId, before: [...before] });
    await http(`/api/session/${encodeURIComponent(ready.sessionId)}/prompt`, {
      method: 'POST', body: { text: request.text }, signal,
    });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const rows = await getMessages(ready.sessionId, signal);
      const text = newReply(rows, before);
      if (text) return save(request, { ...ready, state: 'completed', turnId: request.turnId, replyText: text, settledAt: new Date().toISOString() });
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    throw fault('OpenCode did not complete this turn within the bounded wait. Its native session was retained.',
      'OPENCODE_TURN_TIMEOUT');
  }

  const run = async request => {
    requireProtectedBackend('opencode', env);
    if (request.session?.packId && request.session.packId !== 'personal_operator') {
      throw fault('OpenCode is available only in the personal conversation.', 'OPENCODE_PERSONAL_ONLY', 403);
    }
    request.signal?.throwIfAborted();
    const previous = request.session.openCodeRuntime;
    // A restart or a lost response never authorizes a second native turn.
    if (previous && previous.state === 'running') {
      throw fault('The previous OpenCode turn has not finished.', 'OPENCODE_TURN_RUNNING');
    }
    const settled = await post(request, { key: request.turnId || null, sessionId: previous?.sessionId || null, state: 'running' }, request.signal);
    const text = settled.replyText || '';
    request.onDelta?.(text);
    return {
      text,
      sessionKey: 'opencode:personal:' + request.session.sessionId,
      runId: settled.sessionId,
      metadata: { model: 'opencode-native', provider: 'opencode' },
      tools: { status: 'observed', receipts: [], runId: settled.sessionId },
      backend: 'opencode',
    };
  };

  return Object.assign(run, {
    configured: true,
    // Reconcile a session whose turn state was lost: read the native session back
    // and report the latest assistant reply. Never posts a new turn.
    reconcile: async session => {
      const state = session.openCodeRuntime;
      if (!state?.sessionId) return null;
      if (state.state === 'completed') return { settled: true, text: state.replyText };
      if (!Array.isArray(state.before)) return { settled: false };
      const text = newReply(await getMessages(state.sessionId), new Set(state.before));
      return text ? { settled: true, text } : { settled: false };
    },
  });
}

function newReply(rows, before) {
  const row = rows.find(row => row.id && !before.has(row.id) && row.type === 'assistant'
    && !row.error && row.finish === 'stop');
  return row ? assistantText([row]) : '';
}

module.exports = { configuration, configuredOpenCode, createOpenCodeTransport, assistantText, basicHeader, unwrap };
