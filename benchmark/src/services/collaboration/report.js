'use strict';

const { mean, summarizePairedDeltas } = require('../benchmark/pairedStatistics');
const { matrix, STRATEGIES } = require('./plan');

const count = (values, matches) => values.filter(matches).length;
const sum = (rows, field) => rows.every(row => Number.isSafeInteger(row[field]))
  ? rows.reduce((n, row) => n + row[field], 0) : null;
const rate = (values, matches) => values.length ? count(values, matches) / values.length : null;
const fixed = value => Math.round(value * 10) / 10;

function armSummary(rows) {
  const calls = rows.flatMap(row => row.calls);
  const seats = rows.flatMap(row => row.members);
  const before = seat => seat.initial.pass;
  const after = seat => seat.revised.pass;
  const corrected = seat => !before(seat) && after(seat);
  const regressed = seat => before(seat) && !after(seat);
  return {
    trials: rows.length, passed: count(rows, row => row.verdict.pass),
    finalAccuracy: rate(rows, row => row.verdict.pass),
    calls: calls.length, truncated: count(calls, call => call.truncated),
    inputTokens: sum(calls, 'tokensIn'), outputTokens: sum(calls, 'tokensOut'),
    meanDurationMs: fixed(mean(rows.map(row => row.durationMs))),
    verificationMs: sum(rows, 'verificationMs'),
    team: seats.length ? {
      samples: seats.length,
      initialAccuracy: rate(seats, before), revisedAccuracy: rate(seats, after),
      anyRevisedPassRate: rate(rows, row => row.members.some(after)),
      missedBySynthesis: count(rows, row => row.members.some(after) && !row.verdict.pass),
      solvedBySynthesis: count(rows, row => !row.members.some(after) && row.verdict.pass),
      corrected: count(seats, corrected), regressed: count(seats, regressed),
      changed: count(seats, seat => seat.changed), notesWritten: count(seats, seat => seat.posted),
      sawPeer: count(seats, seat => seat.peersSeen > 0),
      correctedMatchingPeer: count(seats, seat => seat.peersSeen && seat.matchedPeer && corrected(seat)),
      regressedMatchingPeer: count(seats, seat => seat.peersSeen && seat.matchedPeer && regressed(seat))
    } : null
  };
}

// A repetition is another sample of the same problem. Resample problems,
// never a pooled list of seats, rounds or individual model calls.
function contrast(plan, groups, strategy, baseline) {
  const deltas = groups.map(group => Number(group[strategy].verdict.pass) - Number(group[baseline].verdict.pass));
  const byTask = plan.tasks.map(({ id }) => mean(deltas.filter((_, i) => groups[i][strategy].taskId === id)) * 100);
  const stats = summarizePairedDeltas(byTask, { seed: plan.seed });
  return {
    strategy, baseline, wins: count(deltas, d => d > 0), losses: count(deltas, d => d < 0),
    ties: count(deltas, d => d === 0), taskCount: stats.n, deltaPoints: stats.meanDelta,
    interval95Points: stats.bootstrapInterval, lowPairCount: stats.lowPairCount,
    matchingDrafts: baseline === 'solo' ? null : count(groups, group =>
      group[strategy].calls.slice(0, plan.seats).every((call, i) =>
        call.answerHash === group[baseline].calls[i].answerHash))
  };
}

function validateArm(plan, row, pair) {
  const k = row.strategy === 'solo' ? 0 : plan.seats;
  if (!Array.isArray(row.members) || row.members.length !== k
    || row.members.some(m => typeof m.initial?.pass !== 'boolean' || typeof m.revised?.pass !== 'boolean')
    || typeof row.verdict?.pass !== 'boolean' || !Array.isArray(row.calls) || row.calls.length !== 2 * k + 1
    || sum(row.calls, 'cap') !== plan.armBudget) throw new Error('Incomplete or unmatched collaboration arm');
  row.calls.forEach((call, i) => {
    const phase = !k ? 'solo' : i < k ? 'draft' : i < 2 * k ? 'revision' : 'synthesis';
    const seat = i < 2 * k ? i % k + 1 : null;
    if (call.phase !== phase || call.seat !== seat || call.seed !== pair.seed + i
      || call.cap !== (k ? plan.tokens : plan.armBudget)) throw new Error('Mismatched collaboration protocol');
  });
}

function summarize(plan, rows, dryRun) {
  const pairs = matrix(plan);
  const groups = pairs.map(pair => {
    const group = {};
    for (const strategy of STRATEGIES) {
      const matches = rows.filter(row => row.strategy === strategy && row.taskId === pair.taskId && row.repeat === pair.repeat);
      if (matches.length !== 1) throw new Error('Expected one result per task, repetition and strategy');
      validateArm(plan, matches[0], pair);
      group[strategy] = matches[0];
    }
    for (const [index, draft] of group.independent.calls.slice(0, plan.seats).entries()) {
      if (!draft.promptHash || [group.council, group.board].some(arm => arm.calls[index].promptHash !== draft.promptHash)) {
        throw new Error('Draft prompts differ between matched arms');
      }
    }
    return group;
  });
  if (!groups.length || rows.length !== groups.length * STRATEGIES.length) throw new Error('Unexpected collaboration rows');
  const strategies = Object.fromEntries(STRATEGIES.map(strategy => [strategy, armSummary(groups.map(g => g[strategy]))]));
  return {
    kind: dryRun ? 'reference_check' : 'measured',
    planFingerprint: plan.fingerprint, strategies,
    comparisons: dryRun ? [] : [
      ...['council', 'board'].map(strategy => contrast(plan, groups, strategy, 'independent')),
      contrast(plan, groups, 'board', 'council'),
      ...['independent', 'council', 'board'].map(strategy => contrast(plan, groups, strategy, 'solo'))
    ],
    trials: groups.map(group => ({
      taskId: group.solo.taskId, repeat: group.solo.repeat,
      outcomes: Object.fromEntries(STRATEGIES.map(strategy => [strategy, group[strategy].verdict.outcome]))
    }))
  };
}

module.exports = { summarize };
