'use strict';

const { publicAudit } = require('./persona-records');
const written = require('../../public/js/conversation-written');

// The archive is a text reader. It does not enter resume, request recovery,
// work presentation, tool, scene, voice or native-session code paths.
function registerRetiredHistory(router, prefix, { conversations, fail, envelope, retired, archiveWorks }) {
  const scope = prefix === '/private' ? { scopeId: 'personal', packId: 'personal_operator' }
    : { scopeId: 'family', packId: 'kidx_nestor', modeId: 'family' };
  const filter = () => ({ ...scope, backend: 'openclaw', ephemeral: { $ne: true }, turnCount: { $gt: 0 },
    status: retired() ? { $in: ['active', 'closed'] } : 'closed' });
  const summary = ({ sessionId, agentId, backend, lastTurnAt, turnCount, status }) =>
    ({ sessionId, agentId, backend, lastTurnAt, turnCount, status, readOnly: true });

  router.get(prefix + '/sessions/archive', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const { before } = req.query;
      if (before !== undefined && (typeof before !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(before))) {
        return fail(res, 400, 'Invalid archive cursor.');
      }
      const query = filter();
      if (before) {
        const anchor = await conversations.getSession({ ...query, sessionId: before });
        if (!anchor?.lastTurnAt) return fail(res, 409, 'Reload the conversation archive.');
        query.$or = [{ lastTurnAt: { $lt: anchor.lastTurnAt } }, { lastTurnAt: anchor.lastTurnAt, sessionId: { $lt: before } }];
      }
      const rows = await conversations.listSessions(query, { limit: 21, sort: { lastTurnAt: -1, sessionId: -1 } });
      return envelope(res, { sessions: rows.slice(0, 20).map(summary), before: rows.length > 20 ? rows[19].sessionId : null });
    } catch { return fail(res, 503, 'Conversation archive unavailable.'); }
  });

  router.get(prefix + '/sessions/:sessionId/archive', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const query = { ...filter(), sessionId: req.params.sessionId };
      const session = await conversations.getSession(query);
      if (!session) return fail(res, 404, 'Archived conversation not found in this space.');
      const rows = await conversations.readTurns(query);
      if (rows.some(row => row.sessionId !== session.sessionId || row.packId !== session.packId
        || row.scopeId !== session.scopeId)) return fail(res, 409, 'Cannot verify the audience of this transcript.');
      const turns = rows.map(row => {
        const audit = publicAudit(row);
        return { inputText: audit.inputText, replyText: written.text(audit) || audit.replyText,
          outcome: audit.outcome, interrupted: audit.interrupted };
      });
      // Published Main answers can be separate from the guardian's reply.
      // Read only the exact owner's retained texts, without refreshing questions
      // or claiming, acknowledging or re-delivering anything.
      const repo = prefix === '/private' && !session.llmx && archiveWorks?.();
      if (repo) {
        const byTrace = new Map(rows.map((row, i) => [row.traceId, turns[i]]));
        const works = await repo.find({ sessionId: session.sessionId, conversationId: session.conversationId }, 0);
        for (const work of works) {
          const turn = byTrace.get(work.turnId);
          if (!turn || !work.result?.version || work.result.kind === 'no_work') continue;
          const answer = await repo.read(work, work.result.payloadRef);
          if (answer?.text && answer.text !== turn.replyText) (turn.answers ||= []).push(answer.text);
        }
      }
      return envelope(res, { session: summary(session), turns });
    } catch { return fail(res, 503, 'Archived conversation unavailable.'); }
  });
}

module.exports = { registerRetiredHistory };
