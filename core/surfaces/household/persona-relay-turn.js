'use strict';

// Each consultation keeps its original turn and execution owner after detaching.
async function prepare({ entry, session, backend, conversationEnv, clientTurnId, streaming, memberWork, activePersonaTurns, res, conversations, userText, channel, speechLanguage }) {
  const localFamily = backend === 'agentx' && session.scopeId === 'family';
  // OpenCode owns a separate durable journal. Accepted conversation work
  // already owns its slot. Neither may acquire a second identity here.
  const personal = session.packId === 'personal_operator' && session.scopeId === 'personal'
    && ['agentx', 'hermes', 'openclaw'].includes(backend) && !session.inference?.open && session.modeId !== 'open';
  const grants = localFamily ? require('./family-tools').familyToolNames(conversationEnv) : [];
  const soundTurn = ['kidx_nestor', 'kidx_reader'].includes(session.packId) && grants.includes('get_sound');
  const tidyTurn = session.packId === 'kidx_nestor' && grants.includes('family_tidy_session') && grants.includes('family_cards_read');
  const relay = conversationEnv.HOUSEHOLD_CONVERSATION_RELAY_ENABLED === 'true'
    && (localFamily && session.packId === 'kidx_nestor' || personal);
  const localSpoken = backend === 'agentx' && require('./spoken-consultation').enabled(session, channel, conversationEnv);
  if (entry.workId || session.llmx || session.ephemeral || !clientTurnId || !(relay || soundTurn || tidyTurn || localSpoken)) return;
  const accepted = await conversations.acceptTurn({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId,
    modeId: session.modeId, traceId: clientTurnId, clientTurnId, inputText: userText, attachments: entry.attachments,
    channel: channel === 'voice' ? 'voice' : 'text', speechLanguage });
  entry.relayIntake = true; entry.relayDuplicate = accepted.duplicate;
  if (accepted.duplicate) entry.auditWritten = true;
  if ((!localSpoken && backend !== 'hermes') || !streaming || !memberWork || accepted.duplicate) return;
  entry.detach = () => {
    const native = entry.auditContext?.toolEvidence;
    if (entry.detached || entry.executionSettled || entry.abort.signal.aborted) return false;
    if (localSpoken ? !entry.consulting || entry.generated : native?.authority !== 'hermes'
        || !native.runId || native.sessionKey !== 'agentx:personal:' + session.sessionId) return false;
    memberWork.start(session.sessionId, clientTurnId, { agentId: session.agentId || 'main', name: session.persona?.name || 'Nestor',
      question: userText, cancel: () => { entry.interrupted = true; entry.abort.abort(); } });
    entry.detached = true;
    if (activePersonaTurns.get(session.sessionId) === entry) activePersonaTurns.delete(session.sessionId);
    if (!res.writableEnded) res.end();
    return true;
  };
}
module.exports = { prepare };
