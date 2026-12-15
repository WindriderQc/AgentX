'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { createHermesRunTransport, fault } = require('./hermesRunTransport');
const { createHermesProfileJournal } = require('./hermesProfileJournal');
const { directHermesBody } = require('./protectedSources');

const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value);
function nativeSessionId(binding, origin) {
  const { surface, ownerId, conversationId, profileId } = binding;
  return createHash('sha256').update(JSON.stringify([surface, ownerId, conversationId, profileId, origin])).digest('hex');
}
const denied = () => fault('This native profile or conversation is unavailable.', 'HERMES_BINDING_UNAVAILABLE', 403);

// Called at installation by a trusted surface. The profile catalogue and its
// credentials are private instance inputs. The surface owns access control,
// immutable thread bindings, conditional journal writes and archival.
function createHermesProfileSource({ surface, profiles = [], authorize, fetchImpl, recordUsage, pollMs, stopMs }) {
  if (!id(surface) || typeof authorize !== 'function') {
    throw fault('Hermes requires a surface policy and a durable conversation journal.', 'HERMES_PROFILE_CONFIG_INVALID');
  }
  const journal = createHermesProfileJournal(require('../surfaceConversationService').forSurface(surface));
  const installed = new Map();
  const endpoints = new Set();
  const account = recordUsage || (receipt => require('../runtimeUsageService').ingestRuntimeUsage(receipt));
  for (const profile of profiles) {
    const { profileId, label, url, token } = profile;
    let endpoint;
    try { endpoint = new URL(url); } catch { throw fault('Invalid native profile endpoint.', 'HERMES_PROFILE_CONFIG_INVALID'); }
    const origin = endpoint.href.replace(/\/$/, '');
    if (!id(profileId) || installed.has(profileId) || typeof label !== 'string' || !label.trim() || label.length > 120 ||
        !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash ||
        endpoint.search || endpoints.has(origin) || typeof token !== 'string' || !token.trim()) {
      throw fault('Invalid or duplicate native profile configuration.', 'HERMES_PROFILE_CONFIG_INVALID');
    }
    endpoints.add(origin);
    const selection = Object.freeze({ source: 'hermes', mode: 'agent', agentId: profileId });
    const publicProfile = Object.freeze({ name: label, execution: selection });
    const policy = {
      accepts: session => session.binding.surface === surface && session.binding.profileId === profileId,
      sessionKey: session => 'agentx:' + surface + ':' + session.sessionId,
      routingSource: 'hermes/' + profileId,
      prepare: request => ({ body: directHermesBody(request.text), inputPolicy: 'explicit-user-text' }),
      checkReplay(request, state) {
        if (state.sessionKey !== policy.sessionKey(request.session) || state.inputPolicy !== 'explicit-user-text' ||
            typeof state.requestText !== 'string' || !isDeepStrictEqual(state.body, directHermesBody(state.requestText))) throw denied();
      }
    };
    const transport = createHermesRunTransport({ config: { url: origin, token }, policy, fetchImpl, recordUsage: account, pollMs, stopMs,
      persist: (_id, state, expected, session) => journal.persist(session.binding, state, expected),
      archive: (session, previous) => journal.archive(session.binding, previous) });
    installed.set(profileId, { origin, publicProfile, policy, transport });
  }
  async function authorized(actor, profile) {
    return typeof actor?.ownerId === 'string' && Boolean(actor.ownerId.trim()) && actor.ownerId !== 'default' && profile &&
      await authorize(actor, profile.publicProfile.execution, surface) === true;
  }
  async function bound(actor, conversationId, profileId) {
    const profile = installed.get(profileId);
    if (!id(conversationId) || !await authorized(actor, profile)) throw denied();
    const binding = Object.freeze({ surface, ownerId: actor.ownerId, conversationId, profileId });
    const record = await journal.load(binding);
    const sessionId = nativeSessionId(binding, profile.origin);
    if (!record || record.agentSessionKey !== profile.policy.sessionKey({ sessionId })) throw denied();
    const session = { sessionId, binding, hermesRuntime: record.hermesRuntime };
    if (session.hermesRuntime && session.hermesRuntime.sessionKey !== profile.policy.sessionKey(session)) throw denied();
    return { profile, session };
  }
  return Object.freeze({
    async list(actor) {
      const list = [];
      for (const profile of installed.values()) if (await authorized(actor, profile)) list.push(profile.publicProfile);
      return list;
    },
    async sessions(actor) {
      const sessions = [];
      for (const [profileId, profile] of installed) {
        if (!await authorized(actor, profile)) continue;
        for (const row of await journal.list(actor.ownerId, profileId)) {
          const binding = { surface, ownerId: actor.ownerId, conversationId: row.sessionId, profileId };
          if (row.agentSessionKey === profile.policy.sessionKey({ sessionId: nativeSessionId(binding, profile.origin) })) {
            sessions.push({ conversationId: row.sessionId, profileId, name: profile.publicProfile.name, date: row.lastTurnAt || row.createdAt });
          }
        }
      }
      return sessions;
    },
    async history(actor, { conversationId, profileId }) {
      const { session } = await bound(actor, conversationId, profileId);
      const turns = await journal.read(session.binding);
      return turns.map(row => ({ turnId: row.clientTurnId, text: row.inputText, reply: row.replyText, outcome: row.outcome, model: row.model || null }));
    },
    async start(actor, profileId) {
      const profile = installed.get(profileId);
      if (!await authorized(actor, profile)) throw denied();
      const conversationId = randomUUID();
      const binding = { surface, ownerId: actor.ownerId, conversationId, profileId };
      const sessionId = nativeSessionId(binding, profile.origin);
      await journal.create(binding, profile.policy.sessionKey({ sessionId }));
      return { conversationId, execution: profile.publicProfile.execution };
    },
    async turn(actor, { conversationId, profileId, turnId, text, channel = 'text', signal, onDelta }) {
      if (typeof turnId !== 'string' || !/^[\x21-\x7e]{1,160}$/.test(turnId) || typeof text !== 'string' || !text.trim() || text.length > 16000 || !['text', 'voice'].includes(channel)) {
        throw fault('A native turn requires a stable turn identity and user text.', 'HERMES_TURN_INVALID', 400);
      }
      const { profile, session } = await bound(actor, conversationId, profileId);
      const previous = session.hermesRuntime;
      if (previous?.turnId === turnId && previous.requestText !== text) throw fault('The native turn identity already has different text.', 'HERMES_TURN_CONFLICT', 409);
      if (previous?.turnId !== turnId && await journal.previous(session.binding, turnId)) {
        throw fault('This native turn is already archived. Read it in the conversation.', 'HERMES_TURN_ARCHIVED', 409);
      }
      try {
        const result = await profile.transport({ session, text, turnId, channel, signal, onDelta });
        await journal.archive(session.binding, session.hermesRuntime);
        return { ...result, execution: profile.publicProfile.execution };
      } catch (error) {
        const state = session.hermesRuntime;
        if (state?.turnId === turnId && (state.deliveryError || ['failed', 'interrupted', 'cancelled'].includes(state.receipt?.status))) {
          await journal.archive(session.binding, state);
          throw fault('The native turn ended without a confirmed reply.', 'HERMES_TURN_FAILED', 409);
        }
        throw error;
      }
    },
    async reconcile(actor, { conversationId, profileId }) {
      const { profile, session } = await bound(actor, conversationId, profileId);
      return profile.transport.reconcile(session);
    }
  });
}

module.exports = { createHermesProfileSource };
