'use strict';

const { requesterSettleChild } = require('../../../shared/nativeDelegation.cjs');
const { agentIdFor } = require('./conversation-agent');
const { presentApproval } = require('./native-approvals');

function turnExecution(event, channels, entry, backend) {
  return evidence => {
    const continuity = evidence.continuity;
    if (backend !== 'opencode' && continuity && continuity.state !== 'primary') {
      if (continuity.state === 'status_only') entry.statusLanguage = continuity.speechLanguage;
      channels?.streamSpeech();
    }
    event('execution', { evidence });
  };
}

function turnActivity(event, channels, entry) {
  return activity => {
    if (activity?.kind === 'approval' || activity?.kind === 'approval_settled') return presentApproval(event, entry, activity);
    if (activity?.agentId === 'hermes' && activity.kind === 'interim') channels?.releaseInterimSpeech();
    event('status', { phase: 'activity', activity });
  };
}

// Persist the exact foreground native identity without moving another role's
// session key. Background Main uses its original work observer's own binding.
function nativeTurnStarted({ entry, session, turnSession, member, guardianSession, backend, inputOnly, conversations, conversationWorks }) {
  return async (key, runId) => {
    if (entry.workId && runId) await conversationWorks.guardianStarted(entry.workId, key, runId, agentIdFor(turnSession));
    if (runId) entry.auditContext = { ...entry.auditContext,
      toolEvidence: { authority: backend === 'hermes' ? 'hermes' : `openclaw/${agentIdFor(turnSession)}`, sessionKey: key, runId } };
    if (inputOnly && backend === 'openclaw' && session.scopeId === 'personal' && session.packId === 'personal_operator'
        && agentIdFor(turnSession) === 'main' && !entry.workId && !member && !guardianSession
        && key === 'agent:main:household:direct:' + session.sessionId) {
      entry.foregroundRunId = runId;
    }
    if (member || guardianSession) {
      const keys = { ...(session.agentSessionKeys || {}), [agentIdFor(turnSession)]: key };
      await conversations.updateSession({ sessionId: session.sessionId }, { $set: { agentSessionKeys: keys } });
      session.agentSessionKeys = keys;
    } else {
      await conversations.updateSession({ sessionId: session.sessionId }, { $set: { agentSessionKey: key } });
      session.agentSessionKey = key;
    }
    turnSession.agentSessionKey = key;
  };
}

async function isForegroundRun(activeTurns, context, continuity) {
  if (context?.agentId !== 'main' || typeof context.sessionKey !== 'string') return false;
  const session = /^agent:main:household:direct:([a-f0-9-]{36})$/.exec(context.sessionKey);
  const entry = session && activeTurns?.get(session[1]);
  const root = entry?.foregroundRunId;
  const active = () => activeTurns.get(session[1]) === entry && entry.foregroundRunId === root
    && !entry.executionSettled && !entry.interrupted && !entry.abort.signal.aborted;
  if (!/^resp_[a-f0-9-]{36}$/.test(root || '') || !active()) return false;
  if (context.runId === root) return true;
  if (!continuity || !requesterSettleChild(context.sessionKey, context.runId)) return false;
  try {
    const proof = await continuity({ operation: 'foreground_continuation', sessionKey: context.sessionKey,
      runId: root, continuationId: context.runId }, entry.abort.signal);
    return proof?.verified === true && proof.runId === root && proof.sessionKey === context.sessionKey
      && proof.continuationId === context.runId && active();
  } catch { return false; }
}

module.exports = { nativeTurnStarted, isForegroundRun, turnActivity, turnExecution };
