'use strict';

const crypto = require('node:crypto');
const { readingRequested } = require('../../src/services/voice/presentation');
const { turnUsage } = require('../../src/services/conversations/turnAccounting');
const replyChannels = require('./reply-channels');
const { observedTurnPhases } = require('./turn-phase-evidence');

// Publish deterministic and native replies through the same canonical writer.
async function publishTurn({ conversations, entry, backend, traceId, speechLanguage, relayStopped, isLlmX,
    isOpening, sceneProposal, display, mathTurn, clientTurnId, session, pack, channel, userText, replyText, safety,
    childBoundary, sound, metadata, routeTier, fallbackUsed, fallbackReason, knowledge, continuity, toolEvidence,
    speaker, memberPersona, adviceRefs, serverPhases, startedAt }) {
  const saved = await conversations[entry.workId || entry.relayIntake || backend === 'opencode' ? 'settleTurn' : 'recordTurn']({
    ...(entry.companion?.localOnly && !entry.interrupted && !entry.abort.signal.aborted && { outcome: 'completed' }),
    traceId, speechLanguage, ...(relayStopped && { writtenStatus: 'partial', outcome: 'failed' }),
    ...(isLlmX ? { source: 'graphysx-llmx', origin: isOpening ? 'application_opening' : 'human', outcome: 'completed', applicationEvent: entry.applicationEvent || null } : {}),
    ...(sceneProposal ? { sceneProposal } : {}), ...(display.length ? { display: replyChannels.storedDisplay(display) } : {}),
    ...(mathTurn?.scene.kind === 'subtract' ? { familyMathPicture: mathTurn.scene } : {}),
    ...(clientTurnId ? { clientTurnId, interrupted: entry.interrupted } : {}),
    sessionId: session.sessionId,
    packId: pack.id,
    modeId: session.modeId,
    scopeId: session.scopeId,
    channel: channel === 'voice' ? 'voice' : 'text',
    inputText: userText,
    attachments: entry.attachments,
    replyText: replyText, ...(entry.channels ? { written: entry.channels.end().written, speechProjection: { method: backend !== 'opencode' && readingRequested(userText) ? 'full-reading' : 'reply-channels' } } : {}),
    inputSha256: crypto.createHash('sha256').update(userText).digest('hex'),
    replySha256: crypto.createHash('sha256').update(replyText).digest('hex'),
    safetyFlags: safety.flagIds,
    parentAttention: safety.requiresParentAttention,
    ...(safety.deterministicEscalation ? { safetyReply: 'escalation' } : childBoundary ? { safetyReply: 'child_boundary' } : {}),
    soundId: sound?.id || '',
    model: metadata.model || '',
    hostKey: metadata.hostKey || '',
    routingSource: metadata.routingSource || '',
    ...turnUsage(metadata),
    routeTier,
    fallbackUsed,
    fallbackReason,
    knowledgeStatus: knowledge.status,
    knowledgeSourceCount: knowledge.sourceCount,
    knowledgeUsed: knowledge.used === true,
    knowledgeCorpusFingerprint: knowledge.corpusFingerprint,
    personalContinuity: continuity.personal || null, toolEvidence,
    ...(entry.presentationContext && { presentationContext: entry.presentationContext }),
    speakerAgentId: speaker?.agentId || '',
    ...(adviceRefs.length ? { adviceRefs } : {}),
    ...(entry.waitingReaction ? { waitingReaction: entry.waitingReaction } : {}),
    ...(speaker ? { speaker: { ...speaker, personaVersion: memberPersona?.version ?? null } } : {}),
    ...observedTurnPhases(serverPhases, { metadata, toolEvidence, session, channel: channel }),
    durationMs: Date.now() - startedAt
  }, { sessionPatch: isOpening ? {
    'llmx.opening.status': 'completed', 'llmx.opening.completedAt': new Date(),
    'llmx.opening.traceId': traceId, 'llmx.opening.replyText': replyText
  } : {} });
  if (saved && (!saved.outcome || saved.outcome === 'completed') && saved.written?.status !== 'partial'
      && !relayStopped && !isLlmX && !isOpening && !fallbackUsed && !childBoundary) {
    require('./capability-diagnostics').published({ entry, session, channel, userText, replyText, safety, toolEvidence });
  }
  return saved;
}

function routingDetails({ session, metadata, routeTier, fallbackUsed, fallbackReason, holdState, knowledge }) {
  return {
    routing: {
      backend: session.backend || '', provider: metadata.provider || '',
      source: metadata.routingSource || '',
      tier: routeTier,
      fallbackUsed,
      fallbackReason,
      hold: holdState
        ? {
            supported: holdState.supported,
            active: holdState.active,
            phase: holdState.phase,
            expiresAt: holdState.hold?.expiresAt || null
          }
        : null
    },
    knowledge: {
      status: knowledge.status,
      enabled: knowledge.enabled,
      used: knowledge.used,
      sourceCount: knowledge.sourceCount,
      corpusFingerprint: knowledge.corpusFingerprint
    }
  };
}

module.exports = { publishTurn, routingDetails };
