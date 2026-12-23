'use strict';

const { mean, summarizePairedDeltas } = require('../benchmark/pairedStatistics');
const { isDeepStrictEqual } = require('node:util');
const { matrix, STRATEGIES, PROTOCOL, V5, V4, V3, LEGACY, FALLBACK, PUBLIC_FALLBACK } = require('./plan');
const { DRAFT_FORMAT } = require('./formats');
const { EDIT_FORMAT } = require('./edits');
const { originalVerdict, validateSelection } = require('./selection');
const { isPatchStatus } = require('./patchValidation');

const count = (values, matches) => values.filter(matches).length;
const sum = (rows, field) => rows.every(row => Number.isSafeInteger(row[field]))
  ? rows.reduce((n, row) => n + row[field], 0) : null;
const rate = (values, matches) => values.length ? count(values, matches) / values.length : null;
const fixed = value => Math.round(value * 10) / 10;

function patchSummary(calls) {
  const counts = {};
  for (const call of calls) {
    const phase = ['solo', 'synthesis'].includes(call.phase) ? 'final' : call.phase;
    const totals = counts[phase] ??= {};
    totals[call.patch] = (totals[call.patch] || 0) + 1;
  }
  return counts;
}

function executionSummary(plan, rows) {
  const all = rows.flatMap(row => row.calls);
  const actual = all.filter(call => !call.reused);
  const skipped = count(rows, row => row.directSeat !== undefined);
  if (actual.length + skipped !== plan.calls ||
      sum(actual, 'cap') + skipped * plan.caps.synthesis !== plan.maxGeneratedTokens) {
    throw new Error('Dispatch totals differ from the plan');
  }
  return {
    ...(plan.revisionPriority && { skippedSyntheses: skipped }),
    calls: actual.length, reusedDrafts: all.length - actual.length,
    inputTokens: sum(actual, 'tokensIn'), outputTokens: sum(actual, 'tokensOut'),
    truncated: count(actual, call => call.truncated),
    durationMs: rows.reduce((ms, row) => ms + row.durationMs - (row.calls[0].reused ? row.draftMs : 0), 0),
    verificationMs: sum(rows, 'verificationMs')
  };
}

function armSummary(plan, rows) {
  const calls = rows.flatMap(row => row.calls);
  const seats = rows.flatMap(row => row.members);
  const chaired = rows.filter(row => row.calls.at(-1).phase === 'synthesis');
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
    ...(calls[0].patch && { patches: patchSummary(calls) }),
    ...(plan.fallback && {
      selection: {
        originalPassed: count(rows, row => originalVerdict(row).pass),
        applicable: count(rows, row => row.directSeat || row.calls.at(-1).patch === 'applies' || row.fallback),
        ...(plan.revisionPriority && seats.length && {
          directUsed: count(rows, row => row.directSeat),
          directPassed: count(rows, row => row.directSeat && row.verdict.pass),
          syntheses: chaired.length,
          synthesisPassed: count(chaired, row => originalVerdict(row).pass)
        }),
        fallbackUsed: count(rows, row => row.fallback),
        fallbackPassed: count(rows, row => row.fallback && row.verdict.pass),
        ...(plan.publicFallback && seats.length > 0 && {
          publicFailures: count(rows, row => originalVerdict(row).publicPass === false),
          publicFallbackUsed: count(rows, row => row.fallback?.original.publicPass === false),
          publicFallbackPassed: count(rows, row => row.fallback?.original.publicPass === false && row.verdict.pass)
        })
      }
    }),
    team: seats.length ? {
      samples: seats.length,
      initialAccuracy: rate(seats, before), revisedAccuracy: rate(seats, after),
      anyRevisedPassRate: rate(rows, row => row.members.some(after)),
      missedBySynthesis: count(chaired, row => row.members.some(after) && !originalVerdict(row).pass),
      solvedBySynthesis: count(chaired, row => !row.members.some(after) && originalVerdict(row).pass),
      corrected: count(seats, corrected), regressed: count(seats, regressed),
      changed: count(seats, seat => seat.changed), notesWritten: count(seats, seat => seat.posted),
      ...(plan.draftFormat && { notesWithApplicablePatch: rows.reduce((n, row) =>
        n + row.members.filter((member, i) => member.posted && row.calls[i].patch === 'applies').length, 0) }),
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
  const sameChair = groups.filter(group =>
    group[strategy].calls.at(-1).phase === 'synthesis' && group[baseline].calls.at(-1).phase === 'synthesis' &&
    group[strategy].calls.at(-1).promptHash === group[baseline].calls.at(-1).promptHash);
  return {
    strategy, baseline, wins: count(deltas, d => d > 0), losses: count(deltas, d => d < 0),
    ties: count(deltas, d => d === 0), taskCount: stats.n, deltaPoints: stats.meanDelta,
    interval95Points: stats.bootstrapInterval, lowPairCount: stats.lowPairCount,
    ...(plan.sharedDrafts && baseline !== 'solo' && {
      matchingChairInputs: sameChair.length,
      discordantChairVerdicts: count(sameChair, group =>
        originalVerdict(group[strategy]).pass !== originalVerdict(group[baseline]).pass)
    }),
    matchingDrafts: baseline === 'solo' ? null : count(groups, group =>
      group[strategy].calls.slice(0, plan.seats).every((call, i) =>
        call.answerHash === group[baseline].calls[i].answerHash))
  };
}

function validateArm(plan, row, pair) {
  const k = row.strategy === 'solo' ? 0 : plan.seats;
  const direct = row.directSeat !== undefined;
  if ((direct && (!plan.revisionPriority || !k || !Number.isInteger(row.directSeat))) ||
    !Array.isArray(row.members) || row.members.length !== k
    || row.members.some(m => typeof m.initial?.pass !== 'boolean' || typeof m.revised?.pass !== 'boolean')
    || typeof row.verdict?.pass !== 'boolean' || !Array.isArray(row.calls) || row.calls.length !== 2 * k + (direct ? 0 : 1)
    || sum(row.calls, 'cap') !== plan.armBudget - (direct ? plan.caps.synthesis : 0)) throw new Error('Incomplete or unmatched collaboration arm');
  row.calls.forEach((call, i) => {
    const phase = !k ? 'solo' : i < k ? 'draft' : i < 2 * k ? 'revision' : 'synthesis';
    const seat = i < 2 * k ? i % k + 1 : null;
    const expectedReuse = plan.sharedDrafts && phase === 'draft' && row.strategy !== pair.order.find(s => s !== 'solo');
    const validPatch = !plan.patchValidation ? call.patch === undefined
      : isPatchStatus(call.patch) || (plan.protocol === 'agentx.collaboration/v2' && call.patch === 'hunk_counts');
    if (!validPatch || call.phase !== phase || call.seat !== seat || call.seed !== pair.seed + i
      || Boolean(call.reused) !== Boolean(expectedReuse)
      || call.cap !== (plan.caps?.[phase] ?? (k ? plan.tokens : plan.armBudget))
      || (call.tokensOut !== null && (!Number.isSafeInteger(call.tokensOut) || call.tokensOut < 0 || call.tokensOut > call.cap))) {
      throw new Error('Mismatched collaboration protocol');
    }
  });
  if (plan.fallback) validateSelection(plan, row);
  else if (row.fallback !== undefined) throw new Error('Unexpected revision fallback');
}

function validateTrial(plan, rows, pair) {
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
    if (plan.sharedDrafts) {
      for (const arm of [group.council, group.board]) {
        const original = group.independent;
        if (!draft.answerHash || !isDeepStrictEqual({ ...draft, reused: false }, { ...arm.calls[index], reused: false })
          || !isDeepStrictEqual(original.members[index].initial, arm.members[index].initial)
          || original.members[index].posted !== arm.members[index].posted || original.draftMs !== arm.draftMs) {
          throw new Error('Shared draft receipts differ between matched arms');
        }
      }
    }
  }
  return group;
}

function summarize(plan, rows, dryRun) {
  const v6 = plan.protocol === PROTOCOL;
  const v5 = plan.protocol === V5;
  const structuredDrafts = v6 || v5 || plan.protocol === V4;
  const edits = (structuredDrafts || plan.protocol === V3) && plan.suite === 'repo';
  if ((!structuredDrafts && plan.protocol !== V3 && !LEGACY.includes(plan.protocol))
    || plan.revisionPriority !== (v6 ? PUBLIC_FALLBACK : undefined)
    || plan.publicFallback !== (v5 ? PUBLIC_FALLBACK : undefined)
    || (structuredDrafts ? !edits || plan.draftFormat !== DRAFT_FORMAT : plan.draftFormat !== undefined)
    || (plan.protocol !== 'agentx.collaboration/v1' && (!plan.sharedDrafts || !plan.caps))
    || (edits ? !plan.patchValidation || plan.editFormat !== EDIT_FORMAT || plan.fallback !== FALLBACK
      : plan.editFormat !== undefined || plan.fallback !== undefined)) {
    throw new Error('Unknown collaboration protocol');
  }
  const pairs = matrix(plan);
  const groups = pairs.map(pair => validateTrial(plan, rows, pair));
  if (!groups.length || rows.length !== groups.length * STRATEGIES.length) throw new Error('Unexpected collaboration rows');
  const strategies = Object.fromEntries(STRATEGIES.map(strategy => [strategy, armSummary(plan, groups.map(g => g[strategy]))]));
  return {
    kind: dryRun ? 'reference_check' : 'measured',
    planFingerprint: plan.fingerprint, strategies,
    ...(plan.sharedDrafts && {
      execution: executionSummary(plan, rows),
      bySeed: plan.seeds.map((seed, index) => ({
        seed, repeat: index + 1, passed: Object.fromEntries(STRATEGIES.map(strategy =>
          [strategy, count(groups, group => group[strategy].repeat === index + 1 && group[strategy].verdict.pass)]))
      }))
    }),
    comparisons: dryRun ? [] : [
      ...['council', 'board'].map(strategy => contrast(plan, groups, strategy, 'independent')),
      contrast(plan, groups, 'board', 'council'),
      ...['independent', 'council', 'board'].map(strategy => contrast(plan, groups, strategy, 'solo'))
    ],
    trials: groups.map((group, index) => ({
      taskId: group.solo.taskId, repeat: group.solo.repeat,
      ...(plan.sharedDrafts && { seed: pairs[index].seed }),
      ...(plan.revisionPriority && { directSeats: Object.fromEntries(STRATEGIES.filter(s => group[s].directSeat)
        .map(s => [s, group[s].directSeat])) }),
      ...(plan.patchValidation && { patches: Object.fromEntries(STRATEGIES.map(s => [s,
        group[s].directSeat ? 'applies' : group[s].calls.at(-1).patch])) }),
      ...(plan.fallback && { fallbacks: Object.fromEntries(STRATEGIES.filter(s => group[s].fallback).map(s =>
        [s, { seat: group[s].fallback.seat, originalOutcome: group[s].fallback.original.outcome }])) }),
      outcomes: Object.fromEntries(STRATEGIES.map(strategy => [strategy, group[strategy].verdict.outcome]))
    }))
  };
}

module.exports = { summarize, validateTrial };
