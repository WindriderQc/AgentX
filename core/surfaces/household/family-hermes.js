'use strict';

const { createHash } = require('node:crypto');
const { PRINCIPAL_MODEL_ALIAS } = require('../../src/services/routing/principalAlias');
const { remoteModel } = require('../../src/services/routing/localToolOffer');
const { localUrl } = require('../../src/services/images/config');
const { createHermesTurnProvider, authenticated } = require('../../src/services/conversations/hermesTurnProvider');
const { createHermesRunTransport, fault } = require('../../src/services/conversations/hermesRunTransport');
const { protectedSourcesLocalOnly, householdUserText, nativeUserText, sourceTransferError } = require('../../src/services/conversations/protectedSources');

function configuration(env) {
  if (protectedSourcesLocalOnly(env) || env.HOUSEHOLD_CONVERSATION_RELAY_ENABLED !== 'true') return null;
  const token = env.HOUSEHOLD_FAMILY_HERMES_TOKEN, provider = env.HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN;
  if (![token, provider].every(key => typeof key === 'string' && /^\S{16,}$/.test(key) && key !== env.HOUSEHOLD_HERMES_TOKEN)
      || token === provider) return null;
  try {
    const url = localUrl(env.HOUSEHOLD_FAMILY_HERMES_URL);
    if (env.HOUSEHOLD_HERMES_URL && new URL(env.HOUSEHOLD_HERMES_URL).origin === new URL(url).origin) return null;
    return { token, provider, url };
  } catch { return null; }
}

const configuredFamilyHermes = (env = process.env) => Boolean(configuration(env));
const family = s => s?.packId === 'kidx_nestor' && s.scopeId === 'family' && !s.llmx && !s.ephemeral;
const accepts = (s, pack) => family(s) && s.backend === 'hermes' && (!pack || pack.childSafe === true);
const unavailable = () => fault('The dedicated Family profile or its local relay is unavailable.', 'FAMILY_HERMES_UNAVAILABLE', 503);

function selectBackend({ req, env, pack, scopeId, consumer, access, lane, choose }) {
  if (protectedSourcesLocalOnly(env)) lane = null;
  const eligible = pack.childSafe && access === 'child' && !consumer && family({ packId: pack.id, scopeId });
  const requested = req.body?.backend;
  // An operator can qualify one new session before changing the public default.
  const probe = eligible && lane === 'agentx' && requested === 'hermes' && authenticated(req, configuration(env)?.provider);
  if (eligible && (lane === 'hermes' || probe)) {
    if (!configuredFamilyHermes(env)) throw unavailable();
    return 'hermes';
  }
  const selected = protectedSourcesLocalOnly(env) ? requested
    : (pack.childSafe && consumer !== 'llmx' && (lane === 'hermes' ? 'agentx' : lane)) || requested
      || (!pack.childSafe && !consumer ? env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND : null);
  const backend = choose(selected, env);
  if (backend === 'hermes' && (pack.childSafe || consumer || pack.id !== 'personal_operator')) {
    throw fault('This surface has no dedicated Hermes profile.', 'HERMES_SCOPE', 403);
  }
  return backend;
}

// Reuse the local family policy, grants and presentation pipeline for this
// provider. The saved session always identifies the actual native engine.
function usesFamilyProvider(session, pack, env) {
  if (session.backend !== 'hermes' || !pack.childSafe) return false;
  if (!accepts(session, pack) || !configuredFamilyHermes(env)) throw unavailable();
  return true;
}

const sessionKey = (session, turnId) => 'agentx:family:' + session.sessionId + ':'
  + createHash('sha256').update(turnId).digest('hex').slice(0, 32);

// The raw executor accepts concrete targets. Resolve the same local Family task
// as the first round, including topology and context, before any continuation.
// Never send the gateway alias to model lookup or replay an occupied turn.
async function pinTask(routing, body, options) {
  const snapshot = await routing.getEffectiveSnapshot({ includeCatalog: false, signal: options.signal });
  const target = snapshot.tasks?.[body.taskType];
  if (!target?.model || target.model === PRINCIPAL_MODEL_ALIAS
      || target.pinAligned !== true || !target.hostUrl || !(target.contextSize > 0)
      || remoteModel(target.model)) throw unavailable();
  localUrl(target.hostUrl);
  body.model = target.model;
  body.options = { ...body.options, num_ctx: target.contextSize };
  options.hostUrl = target.hostUrl;
  if (target.topology) options.topology = target.topology;
}

function createFamilyHermes({ env, persist, conversations, fetchImpl, routing }) {
  const config = configuration(env);
  const provider = createHermesTurnProvider({ token: config?.provider,
    // Exclude the generic runtime preamble, environment and session metadata.
    persona: system => /^<family-persona>([\s\S]{1,8192}?)<\/family-persona>/.exec(system)?.[1].trim() });
  const policy = {
    accepts, sessionKey, routingSource: 'hermes/family',
    prepare(request) {
      if (!accepts(request.session, request.pack) || !request.turnId) throw sourceTransferError();
      return { body: { input: [{ role: 'user', content: nativeUserText(request) }], instructions: request.binding } };
    },
    checkReplay({ session }, state) {
      if (!accepts(session) || state.sessionKey !== sessionKey(session, state.turnId)
          || state.body?.input?.length !== 1 || state.body.input[0]?.role !== 'user'
          || state.body.input[0].content !== state.requestText || !/^AgentX-Turn [0-9a-f-]{36}$/.test(state.body.instructions)) {
        throw sourceTransferError();
      }
    }
  };
  // A disconnected turn may already have executed a tool. Keep its identity,
  // never reconstruct tool effects or deliver a fresh action during recovery.
  async function archive(session, state) {
    if (state.sessionKey !== sessionKey(session, state.turnId)) throw sourceTransferError();
    const scope = { sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId, traceId: state.turnId };
    const turn = await conversations.getTurn(scope);
    if (turn?.outcome !== 'pending') return;
    if (turn.inputText !== state.requestText) throw sourceTransferError();
    await conversations.settleTurn({ ...scope, outcome: 'failed', replyText: '', writtenStatus: 'partial',
      toolEvidence: { authority: 'hermes/family', runId: state.runId, status: 'failed', receipts: [], error: 'FAMILY_DELIVERY_UNCONFIRMED' } });
    return { state: 'failed' };
  }
  const transport = createHermesRunTransport({ config, policy, persist, archive, fetchImpl });
  async function execute({ resolveFamilyContext, ...request }, local) {
    if (!config || !accepts(request.session, request.pack) || !request.turnId || request.openTarget || request.attachments?.length) throw unavailable();
    const text = request[householdUserText];
    // The local provider can generate text before Hermes forwards it. Both
    // observations use Core's clock, and neither advances the public stream.
    const providerTiming = {};
    const slot = provider.bind(text, async (role, onDelta, stop) => {
      const signal = request.signal ? AbortSignal.any([request.signal, stop]) : stop;
      // Only the authenticated, single-use provider can join the pending
      // context read. Neither the resolver nor its result enters the run.
      signal.throwIfAborted();
      let turnContext = request.turnContext;
      if (resolveFamilyContext !== undefined) {
        try { turnContext = await resolveFamilyContext(); }
        catch { turnContext = null; }
        signal.throwIfAborted();
        if (typeof turnContext !== 'string') throw fault('Family context is unavailable.', 'FAMILY_CONTEXT_UNAVAILABLE');
      }
      return local({
        ...request, backend: 'agentx', bindFamilyTask: (body, options) => pinTask(routing, body, options), spoken: null,
        signal, turnContext,
        agentxInstructions: [request.agentxInstructions, role].filter(Boolean).join('\n\n'),
        onDelta(delta) {
          if (providerTiming.firstOutputAt == null && typeof delta === 'string' && delta.trim()) providerTiming.firstOutputAt = Date.now();
          onDelta(delta);
        },
        onExecution: info => request.onExecution?.({ ...info, backend: 'hermes' })
      });
    });
    try {
      const native = await transport({ ...request, text, binding: slot.instructions, providerTiming });
      if (slot.failure) throw slot.failure;
      const result = slot.result;
      if (!result || native.text.trim() !== result.text.trim()) throw fault('Family delivery could not be verified.', 'FAMILY_HERMES_MISMATCH');
      return { ...native, metadata: { ...result.metadata, runId: native.metadata.runId, phases: native.metadata.phases,
        routingSource: result.metadata.conversationContinuity?.state && result.metadata.conversationContinuity.state !== 'primary'
          ? result.metadata.routingSource : 'hermes/family' },
        continuity: result.metadata.conversationContinuity?.state && result.metadata.conversationContinuity.state !== 'primary'
          ? undefined : { status: 'ready', source: 'hermes/family', sessionKey: native.sessionKey },
        tools: { ...result.tools, runId: native.metadata.runId, sessionKey: native.sessionKey, profile: 'family', runtime: 'hermes' } };
    } catch (error) { throw slot.failure || error; }
    finally { slot.close(); }
  }
  return { execute, handle: provider.handle, reconcile: session => config ? transport.reconcile(session) : null };
}

module.exports = { configuredFamilyHermes, createFamilyHermes, usesFamilyProvider, selectBackend, accepts, pinTask };
