'use strict';

const { createHash } = require('node:crypto');

// Household already owns its turns, including failures and interrupted replies.
// Include only the additional native exchanges, positioned before the next
// Household prompt. Native pages run newest first, even across cursor boundaries.
async function readHistory({ id, revision, page, loadTurns, nativeMessageId, assistantText }) {
  const head = await page({ limit: 1, order: 'desc' });
  const latest = head.data[0];
  const version = createHash('sha256').update(JSON.stringify([id, latest?.id, latest?.finish,
    latest?.time?.completed, latest?.error?.code])).digest('hex');
  if (revision === version) return { sessionId: id, revision, unchanged: true };

  const seen = new Set(), pairs = [];
  let cursor, answer = '';
  // Limit native work even when a single tool-heavy turn fills many pages.
  for (let index = 0; index < 15; index++) {
    const result = await page({ limit: 200, ...(cursor ? { cursor } : { order: 'desc' }) });
    for (const row of result.data) {
      if (!row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      if (row.type === 'assistant' && row.finish === 'stop' && !row.error && !answer) {
        answer = assistantText([row]);
      }
      if (row.type !== 'user') continue;
      pairs.push({ id: row.id, text: row.text, created: row.time?.created, answer });
      answer = '';
    }
    cursor = result.cursor?.next;
    if (!cursor || pairs.length >= 500) break;
  }
  const local = new Map(), legacy = [];
  for (const row of await loadTurns()) {
    if (!row.clientTurnId) continue;
    const key = nativeMessageId(id, row.clientTurnId);
    if (seen.has(key)) local.set(key, row.clientTurnId);
    else legacy.push(row);
  }

  const turns = [];
  let beforeTurnId = null;
  for (const pair of pairs.slice(0, 500)) {
    // Before native prompt IDs were supplied, only coalesce a unique matching
    // exchange near the saved reply time. Never match on the question alone.
    if (!local.has(pair.id) && pair.answer && pair.created) {
      const matches = legacy.filter(row => row.inputText === pair.text && row.replyText === pair.answer
        && Math.abs(Date.parse(row.createdAt) - pair.created) < 120000);
      if (matches.length === 1) {
        local.set(pair.id, matches[0].clientTurnId);
        legacy.splice(legacy.indexOf(matches[0]), 1);
      }
    }
    if (local.has(pair.id)) beforeTurnId = local.get(pair.id);
    else if (typeof pair.text === 'string') {
      turns.push({ id: pair.id, inputText: pair.text, replyText: pair.answer, beforeTurnId });
    }
  }
  return { sessionId: id, revision: version, turns: turns.reverse(), truncated: Boolean(cursor) || pairs.length > 500 };
}

module.exports = { readHistory };
