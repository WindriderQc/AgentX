'use strict';

// A child checks a Kids Room chore by voice (/kids).
//
// Core settles the turn before any model runs: the child's own words are
// matched to one open chore (choreCheckIn), the existing family check-in moves
// it to the parent's review, and the reply is written from that receipt. When
// the words fit several chores or children, the reply is a question and its
// candidates stay on the turn's receipt for the answer. Words that match
// nothing are left to the conversation, which cannot check anything in.

const { resolveCheckIn } = require('../../src/domains/household/choreCheckIn');
const { readChoreRooms } = require('./family-context');

const TOOL = 'family_chore_check_in';
const AUTHORITY = 'core.family-chores';
const MAX_SAID = 300;

const quoted = title => `« ${String(title).slice(0, 120)} »`;

function sentences(language) {
  const english = language === 'en';
  const list = names => names.length > 1
    ? `${names.slice(0, -1).join(', ')} ${english ? 'or' : 'ou'} ${names.at(-1)}` : names[0] || '';
  return english ? {
    checked: ({ child, title }) => `Checked, ${child}: ${quoted(title)}. Dad will look at it.`,
    waiting: ({ child, title }) => `${quoted(title)} is already checked, ${child}. Dad will look at it.`,
    failed: ({ title }) => `I could not check ${quoted(title)}. Nothing changed. Try again, or check it on your card.`,
    child: candidates => `Who finished ${quoted(candidates[0].title)}: ${list(candidates.map(row => row.child))}?`,
    chore: candidates => `Which task is done, ${candidates[0].child}: ${list(candidates.map(row => quoted(row.title)))}?`
  } : {
    checked: ({ child, title }) => `C’est coché, ${child} : ${quoted(title)}. Papa va regarder.`,
    waiting: ({ child, title }) => `${quoted(title)} est déjà cochée, ${child}. Papa va regarder.`,
    failed: ({ title }) => `Je n’ai pas réussi à cocher ${quoted(title)}. Rien n’a changé. Réessaie, ou coche-la sur ta carte.`,
    child: candidates => `Qui a fini ${quoted(candidates[0].title)} : ${list(candidates.map(row => row.child))} ?`,
    chore: candidates => `Quelle tâche est finie, ${candidates[0].child} : ${list(candidates.map(row => quoted(row.title)))} ?`
  };
}

/** The candidates of the question Core asked on this turn, if it asked one. */
function pendingQuestion(turn) {
  const receipt = turn?.toolEvidence?.authority === AUTHORITY
    ? turn.toolEvidence.receipts?.find(row => row.tool === TOOL && row.status === 'needs_choice') : null;
  return Array.isArray(receipt?.candidates) ? receipt.candidates : null;
}

/** The child's own words, which the page sends beside the text it may prefix with context. */
function saidBy(body, text) {
  const said = typeof body?.kidsRoom?.said === 'string' ? body.kidsRoom.said.trim() : '';
  return said && said.length <= MAX_SAID && String(text).endsWith(said) ? said : '';
}

function reply(text, receipt) {
  return { text, metadata: { model: 'agentx-status', routingSource: AUTHORITY },
    continuity: { status: 'not-required', source: AUTHORITY },
    tools: { authority: AUTHORITY, status: 'observed', receipts: [{ tool: TOOL, ...receipt }] } };
}

/**
 * The local reply of a Kids Room turn that checks a chore or asks which one,
 * or null when the turn belongs to the conversation.
 *
 * Reading happens here; the check-in itself runs only when the turn engine
 * calls the returned reply, after its safety checks.
 */
async function prepareChoreCheckIn({ said, session, familyTasks, conversations, logger, now = () => new Date() }) {
  if (!said || !familyTasks || session.scopeId !== 'family') return null;
  let outcome;
  try {
    const previous = await conversations.getTurn({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId });
    outcome = resolveCheckIn({ text: said, rooms: await readChoreRooms(familyTasks), pending: pendingQuestion(previous) });
  } catch (error) {
    // Unreadable chores leave the turn to the conversation, which claims nothing.
    logger?.error?.('Kids Room chore check-in could not read the board', { error: error.message });
    return null;
  }
  if (!outcome) return null;
  return async language => {
    const say = sentences(language), at = now().toISOString();
    if (outcome.outcome === 'ask') {
      return reply(say[outcome.about](outcome.candidates), { status: 'needs_choice', at, about: outcome.about,
        candidates: outcome.candidates.map(({ profileId, ref }) => ({ profileId, ref })) });
    }
    const { profileId, ref, title, child } = outcome.candidate;
    try {
      const receipt = await familyTasks.checkIn({ profileId, ref });
      if (receipt?.chore?.status !== 'review') throw new Error('The check-in receipt does not show the chore in review');
      return reply(say[receipt.alreadyWaiting ? 'waiting' : 'checked']({ child, title: receipt.chore.title || title }),
        { status: 'completed', at, profileId, ref, alreadyWaiting: receipt.alreadyWaiting === true });
    } catch (error) {
      logger?.error?.('Kids Room chore check-in failed', { error: error.message });
      return reply(say.failed({ title }), { status: 'failed', at, profileId, ref, error: String(error.code || 'FAMILY_CHECK_IN_FAILED') });
    }
  };
}

module.exports = { TOOL, AUTHORITY, pendingQuestion, prepareChoreCheckIn, saidBy };
