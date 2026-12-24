'use strict';

// The opening of a spoken personal conversation, put to use.
//
// A model with sliding-window attention can resume its prompt cache only near
// the end of the previous prompt. A new native session changes a late section
// of the agent's system prompt, so the first spoken turn read the whole prompt
// again: seconds of silence before the first word. While the page speaks its
// greeting, Core therefore runs one small turn in the conversation's own
// native session. It tells the agent that it has just greeted the owner, has
// it repeat that greeting as its reply, and leaves the session's exact prompt
// in the model's cache: the first real turn only appends to it.
//
// The reply has to be real words. Asked for a throwaway token, the agent
// answered with its silent-reply marker, the gateway dropped that exchange,
// and the first real turn followed an emptied message with no reply: about
// one first turn in ten then filled its output budget with no text.
//
// The warm-up is not a turn of the conversation: nothing is recorded, spoken
// or shown, and it never runs once someone has spoken. A warm-up that fails or
// is skipped costs nothing but the old first-turn delay.
//
// The model keeps one prompt in its cache. A warm-up for a newly opened
// conversation would take that place from a conversation someone is still
// having with the same agent, whose next turn would then read its whole prompt
// again. So the warm-up yields: it is skipped while another conversation of the
// same agent has had a turn within LIMITS.liveMs.

const LIMITS = Object.freeze({ greeting: 300, deadlineMs: 60000, liveMs: 180000 });
const PRIVATE_SCOPE = Object.freeze({ packId: 'personal_operator', scopeId: 'personal' });

function openingEvent() {
  return '[Household application event; no human utterance]\n'
    + 'The owner has just opened a spoken conversation and has not asked anything yet. Greet him.';
}
// The greeting is already being spoken by the page: the agent's reply is that same sentence, so the record matches what was heard.
const openingDirective = greeting => 'This needs no tool and no other words. Your whole reply is this greeting, exactly as written: '
  + `«${greeting}». It is the sentence the owner is hearing from you right now; never answer with a silent-reply marker.`;

function createVoiceWarmup({ conversations, executeConversation, conversationBackend, conversationEnv, packById, instructions, requireNativeAgent = async () => {},
  agentIdFor, logger = null, deadlineMs = LIMITS.deadlineMs, now = () => Date.now() }) {
  const running = new Map(); // sessionId -> promise that never rejects
  const lastTurn = new Map(); // agentId -> { sessionId, at } of its latest real turn; in memory, a restart only costs one misplaced warm-up
  // Off unless the instance turns it on: its first real use was followed by a turn that
  // produced no deliverable text, and that link is not ruled out yet.
  const enabled = () => String(conversationEnv?.HOUSEHOLD_VOICE_WARMUP || '').trim().toLowerCase() === 'true';

  /** Settles when no warm-up runs in this conversation's native session. */
  const settled = sessionId => running.get(sessionId) || Promise.resolve();

  /** A real turn is starting in this conversation: its prompt is the one worth keeping in the cache. */
  function noteTurn(session) {
    lastTurn.set(agentIdFor(session), { sessionId: session.sessionId, at: now() });
  }

  function start(session, greeting) {
    if (require('../../src/services/conversations/protectedSources').protectedSourcesLocalOnly(conversationEnv)) return { started: false, reason: 'protected_sources_local_only' };
    if (require('../../src/services/conversations/protectedSources').nativeInputOnly('openclaw', conversationEnv)) return { started: false, reason: 'explicit_input_only' };
    if (!enabled()) return { started: false, reason: 'disabled' };
    if (conversationEnv.PERSONAL_CONVERSATION_WORK_MODE === 'native' && conversationEnv.PERSONAL_CONVERSATION_GUARDIAN_AGENT_ID
        && session.packId === PRIVATE_SCOPE.packId && session.scopeId === PRIVATE_SCOPE.scopeId && agentIdFor(session) === 'main') {
      return { started: false, reason: 'dedicated_guardian' };
    }
    const pack = packById(session.packId);
    const selectedMode = pack?.modes.find(mode => mode.id === session.modeId);
    const text = String(greeting || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.greeting);
    if (!pack || !selectedMode || !text) return { started: false, reason: 'unavailable' };
    if (session.turnCount > 0 || session.agentSessionKey) return { started: false, reason: 'already_started' };
    if (running.has(session.sessionId)) return { started: false, reason: 'running' };
    if (conversationBackend(session.backend, conversationEnv) !== 'openclaw') return { started: false, reason: 'not_native' };
    const live = lastTurn.get(agentIdFor(session));
    if (live && live.sessionId !== session.sessionId && now() - live.at < LIMITS.liveMs) return { started: false, reason: 'other_conversation_live' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Opening warm-up timed out.')), deadlineMs);
    const run = (async () => {
      await requireNativeAgent(agentIdFor(session));
      await executeConversation({ backend: 'openclaw', session, pack, text: openingEvent(), history: [], streaming: false, channel: 'voice',
        conversationFeatures: {}, attachments: [], instructions: instructions(session, pack, selectedMode), turnDirective: openingDirective(text),
        signal: controller.signal,
        onStarted: async key => { await conversations.updateSession({ sessionId: session.sessionId }, { $set: { agentSessionKey: key } }); },
        onDelta: () => {} });
    })().catch(error => { logger?.warn?.('Household opening warm-up did not complete', { error: error.message }); })
      .finally(() => { clearTimeout(timer); running.delete(session.sessionId); });
    running.set(session.sessionId, run);
    return { started: true };
  }

  function register(router) {
    router.post('/private/sessions/:sessionId/warm', async (req, res) => {
      const session = await conversations.getSession({ sessionId: req.params.sessionId }).catch(() => null);
      if (!session || session.status !== 'active' || session.packId !== PRIVATE_SCOPE.packId || session.scopeId !== PRIVATE_SCOPE.scopeId) {
        return res.status(404).json({ ok: false, status: 'error', code: 'VOICE_PERSONA_SESSION_NOT_FOUND', message: 'Voice persona session not found' });
      }
      let result;
      try { result = start(session, req.body?.greeting); } catch (error) { result = { started: false, reason: 'unavailable' }; logger?.warn?.('Household opening warm-up was not started', { error: error.message }); }
      return res.status(result.started ? 202 : 200).json({ ok: true, status: 'success', data: result });
    });
  }

  return { start, settled, noteTurn, register, enabled };
}

module.exports = { createVoiceWarmup, openingEvent, openingDirective, LIMITS };
