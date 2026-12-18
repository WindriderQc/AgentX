'use strict';

const { createHash } = require('node:crypto');
const { observedTurnPhases } = require('./turn-phase-evidence');
const { createReplyChannels, plainReply, storedDisplay } = require('./reply-channels');

// OpenCode returns a single mixed answer. After the shared channels divert
// screen blocks and secrets, read all remaining prose in its original order.
// Live and recovered turns use the same projection.
function speechOptions(language) {
  const fallback = language === 'en' ? 'The details are on screen.' : 'Les détails sont à l’écran.';
  const command = /^(?:\$|git|npm|npx|node|python3?|curl|sudo|docker|cd|echo|pip|bash|ssh|pwsh)\s/;
  const technical = /[{}`=<>|\\]|\$[A-Za-z_(]|;\s*$|(?:^|\s)(?:[+-]-?[a-zA-Z]|@|#|\/\/)|\w+\(|^(?:const|let|var|def|function|import|export|return|class|SELECT|FROM|INSERT|UPDATE|DELETE)\s/;
  function projectCompletedSpeech(text) {
    const lines = text.replace(/~~~[\s\S]*?(?:~~~|$)/g, '').replace(/`[^`\n]+`/g, '')
      // An unlabelled replacement hunk has both signs. A Markdown list
      // uses the same marker throughout.
      .replace(/^(?:[+-][^\n]*(?:\n|$))+/gm, group => /^-/m.test(group) && /^\+/m.test(group) ? '' : group)
      .replace(/\((?:à l’écran|on screen)\)/gi, '').split('\n');
    const prose = [];
    let patch = false;
    for (const raw of lines) {
      if (/^(?:diff --git |index [a-f\d]+\.\.|--- |\+\+\+ |@@ )/.test(raw)) { patch = true; continue; }
      if (patch && /^[+\- ]/.test(raw)) continue;
      patch = false;
      const line = plainReply(raw.replace(/^\s*(?:[-+*•]|\d{1,3}[.)])\s+/, '')).replace(/[ \t]{2,}/g, ' ');
      if (command.test(line)) continue;
      for (const sentence of line.split(/(?<=[.!?])\s+/)) {
        if (/[\p{L}\p{N}]/u.test(sentence) && !command.test(sentence) && !technical.test(sentence)) prose.push(sentence);
      }
    }
    return prose.join('\n').replace(/([.!?])\n/g, '$1 ') || fallback;
  }
  return { readAloud: false, speakFullLists: true, projectCompletedSpeech };
}

const scope = ({ sessionId, packId, scopeId }) => ({ sessionId, packId, scopeId });
// Core turn identities are unique across the surface. Browser identities belong
// to one conversation, including when two tabs reuse the same client id.
const traceFor = (session, turnId) => 'opencode-' + createHash('sha256')
  .update(JSON.stringify([session.sessionId, turnId])).digest('hex');
const conflict = () => Object.assign(new Error('This turn identity belongs to another request.'),
  { code: 'CONVERSATION_TURN_CONFLICT', statusCode: 409 });

function journal(conversations) {
  async function persist(sessionId, state, expected, request) {
    const basis = Object.fromEntries(Object.entries(expected).map(([key, value]) =>
      ['openCodeRuntime.' + key, value === undefined ? { $exists: false } : value]));
    if (state.state === 'running') {
      const { session, turnId, channel, speechLanguage, text } = request;
      state.traceId = traceFor(session, turnId);
      const accepted = await conversations.acceptTurn({ ...scope(session), modeId: session.modeId,
        traceId: state.traceId, clientTurnId: turnId, inputText: text, channel: channel === 'voice' ? 'voice' : 'text',
        speechLanguage, attachments: [] }, { sessionPatch: { openCodeRuntime: state }, sessionConditions: basis });
      if (accepted.duplicate) throw Object.assign(new Error('This turn has already been admitted. Read the original turn.'),
        { code: 'OPENCODE_ALREADY_ACCEPTED', statusCode: 202, savedTurn: receipt(accepted.turn) });
      return;
    }
    const updated = await conversations.updateSession({ sessionId, status: 'active', ...basis }, { $set: { openCodeRuntime: state } });
    if (!updated) throw Object.assign(new Error('The OpenCode conversation journal changed. Check the saved turn.'),
      { code: 'OPENCODE_JOURNAL_CHANGED', statusCode: 409 });
  }

  async function archive(session, state) {
    if (!state.traceId) return; // Legacy journals had no canonical pending slot.
    const query = { ...scope(session), traceId: state.traceId };
    const previous = await conversations.getTurn(query);
    if (!previous || previous.clientTurnId !== state.turnId || previous.inputSha256 !== state.inputSha256) throw conflict();
    if (previous.outcome !== 'pending') return;
    const failed = state.state === 'failed';
    const channels = createReplyChannels({ allowSecrets: true, language: previous.speechLanguage, ...speechOptions(previous.speechLanguage) });
    channels.push(failed ? '' : state.replyText);
    const parsed = channels.end({ completed: true });
    const settled = await conversations.settleTurn({ ...query, inputText: previous.inputText, speechLanguage: previous.speechLanguage,
      outcome: failed ? 'failed' : 'completed', replyText: failed ? '' : plainReply(parsed.say),
      written: parsed.written, display: storedDisplay(parsed.display), model: failed ? '' : state.model,
      routeTier: 'agent', routingSource: 'opencode', knowledgeStatus: 'not-transmitted', knowledgeUsed: false,
      toolEvidence: { authority: 'opencode', status: failed ? 'failed' : 'observed', receipts: [], runId: state.sessionId,
        ...(failed ? { failure: state.failure } : { recovered: true }) },
      ...observedTurnPhases({}, { session, channel: previous.channel, metadata: failed ? {} :
        { model: state.model, provider: 'opencode', routingSource: 'opencode', runId: state.sessionId } }) });
    if (!settled || settled.outcome === 'pending') throw new Error('The original OpenCode turn could not be published.');
  }
  return { persist, archive };
}

async function replay({ session, conversations, executeConversation, turnId, text, attachmentIds, signal }) {
  const lookup = { ...scope(session), clientTurnId: turnId };
  let turn = await conversations.getTurn(lookup);
  if (!turn) return null;
  if (turn.inputText !== text || attachmentIds?.length || turn.attachments?.length) throw conflict();
  if (turn.outcome === 'pending' && session.openCodeRuntime?.turnId === turnId) {
    await executeConversation.reconcile?.(session, signal);
    turn = await conversations.getTurn(lookup);
  }
  return receipt(turn);
}

function receipt(turn) {
  return { accepted: true, turnId: turn.clientTurnId, traceId: turn.traceId, outcome: turn.outcome, replayed: true,
    reply: turn.outcome === 'completed' ? { text: turn.replyText, language: turn.speechLanguage, speaker: turn.speaker } : null,
    audit: { id: String(turn._id), traceId: turn.traceId, createdAt: turn.createdAt },
    phaseEvidence: turn.phaseEvidence, written: turn.written, display: turn.display };
}

module.exports = { journal, traceFor, replay, speechOptions };
