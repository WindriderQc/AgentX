'use strict';

const { prepareEvaluation, V5, PROTOCOL } = require('../../../src/services/collaboration/plan');
const { runEvaluation } = require('../../../src/services/collaboration/evaluation');
const { summarize } = require('../../../src/services/collaboration/report');
const { fallbackSeat } = require('../../../src/services/collaboration/selection');

const right = 'REPLACE src/sum.js 2 2\n  return a + b;\nEND';
const wrong = 'REPLACE src/sum.js 2 2\n  return b;\nEND';
const publicFail = 'REPLACE src/sum.js 2 2\n  return 0;\nEND';
const regression = 'REPLACE src/sum.js 2 2\n  return a;\nEND';
const invalid = 'REPLACE src/sum.js 2 20\n  return b;\nEND';

async function sample(answers, protocol = V5) {
  const expected = protocol === V5 ? 12 : answers.length;
  const prepared = prepareEvaluation({ suite: 'repo', tasks: ['sum-sign'] }, protocol);
  const grade = jest.fn((answer, patch) => {
    if (patch.status !== 'applies') return { pass: false, outcome: 'patch_rejected' };
    if (answer === publicFail) return { pass: false, outcome: 'public_failed', publicPass: false };
    if (answer === regression) return { pass: false, outcome: 'regression_failed', publicPass: true };
    return { pass: answer === right, outcome: answer === right ? 'pass' : 'hidden_failed', publicPass: true };
  });
  prepared.tasks[0].grade = grade;
  const callModel = jest.fn(async () => {
    const content = answers.shift();
    return { content: content ?? right, doneReason: content === null ? 'length' : 'stop',
      metrics: { evalCount: 2 } };
  });
  const result = await runEvaluation({ ...prepared, callModel });
  expect(answers).toEqual([]);
  expect(callModel).toHaveBeenCalledTimes(expected);
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/hidden_failed|patch_rejected/);
  return { ...result, plan: prepared.plan, grade, callModel };
}

test('first applicable revision wins even when a later seat passes and the selected one fails', async () => {
  const { report, rows, grade } = await sample([invalid, right, right,
    wrong, right, invalid, right, wrong, invalid, right, right, wrong]);
  const [solo, independent, council, board] = rows;
  expect(solo.fallback).toBeUndefined();
  expect(independent.fallback).toMatchObject({ seat: 1, original: { outcome: 'patch_rejected' } });
  expect(independent.verdict).toEqual({ pass: false, outcome: 'hidden_failed', publicPass: true });
  expect(council.fallback.seat).toBe(1);
  expect(council.verdict.pass).toBe(true);
  expect(board.fallback).toBeUndefined();
  expect(board.verdict.outcome).toBe('hidden_failed');
  expect(grade).toHaveBeenCalledTimes(12);
  expect(report.strategies.independent.selection).toMatchObject({
    originalPassed: 0, applicable: 1, fallbackUsed: 1, fallbackPassed: 0
  });
  expect(report.strategies.council.selection.fallbackPassed).toBe(1);
  expect(report.strategies.board.selection.fallbackUsed).toBe(0);
  expect(report.trials[0].outcomes).toMatchObject({ independent: 'hidden_failed', council: 'pass' });
  expect(report.execution).toMatchObject({ calls: 12, outputTokens: 24 });
  expect(JSON.stringify({ report, rows })).not.toMatch(/return a|return b|REPLACE|src\/sum/);
});

test('failed, empty or cut synthesis only uses complete revisions and never falls back to a valid draft', async () => {
  const { rows, report } = await sample([null, right, right,
    null, invalid, invalid, invalid, right, null, null, wrong, '']);
  expect(rows[0].verdict.outcome).toBe('truncated');
  expect(rows[1].fallback).toBeUndefined();
  expect(rows[1].verdict.outcome).toBe('patch_rejected');
  expect(rows[2].fallback).toMatchObject({ seat: 2, original: { outcome: 'truncated' } });
  expect(rows[3].fallback).toMatchObject({ seat: 2, original: { outcome: 'empty' } });
  expect(rows[3].verdict.outcome).toBe('hidden_failed');
  expect(report.strategies.independent.selection.applicable).toBe(0);
  expect(report.strategies.council.patches.final).toEqual({ truncated: 1 });
  expect(report.strategies.council.team.missedBySynthesis).toBe(1);
});

test('fallback and raw synthesis rates remain distinct even on identical chair prompts', async () => {
  const { report } = await sample([right, right, right,
    right, wrong, right, right, wrong, invalid, right, wrong, right]);
  expect(report.comparisons[0]).toMatchObject({
    matchingChairInputs: 1, discordantChairVerdicts: 1, wins: 0, ties: 1, losses: 0
  });
  expect(report.strategies.council.passed).toBe(1);
  expect(report.strategies.council.selection.originalPassed).toBe(0);
});

test('the report rejects an altered seat, grade, patch or fallback policy', async () => {
  const { rows, plan } = await sample([right, right, right,
    right, wrong, invalid, right, right, right, right, right, right]);
  for (const change of [
    row => { row.fallback.seat = 2; },
    row => { row.fallback.original.pass = true; },
    row => { row.fallback.original.outcome = 'hidden_failed'; },
    row => { row.verdict = row.members[1].revised; },
    row => { delete row.fallback; },
    row => { delete row.calls[2].patchHash; },
    row => { row.calls[2].truncated = true; },
    row => { row.calls[2].patch = 'hunk_counts'; }
  ]) {
    const altered = structuredClone(rows);
    change(altered[1]);
    expect(() => summarize(plan, altered, false)).toThrow();
  }
  expect(() => summarize({ ...plan, fallback: 'best' }, rows, false)).toThrow(/protocol/);
});

test('four seats keep revision order and ignore public results for an inapplicable chair', () => {
  const calls = Array.from({ length: 4 }, (_, i) => ({
    phase: 'revision', seat: i + 1, patch: i > 1 ? 'applies' : 'malformed'
  }));
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'scope' }])).toBe(3);
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'applies' }])).toBeNull();
  const checks = { synthesis: false, revisions: [true, true, false, true] };
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'scope' }], checks)).toBe(3);
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'applies' }], checks)).toBe(4);
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'applies' }],
    { ...checks, synthesis: true })).toBeNull();
});

test('a public failure uses the first public pass, never a draft or Solo, with no extra calls or grading', async () => {
  const { rows, report, grade } = await sample([publicFail, right, right,
    publicFail, right, publicFail, invalid, right, publicFail, publicFail, invalid, publicFail]);
  const [solo, independent, council, board] = rows;
  expect(solo.fallback).toBeUndefined();
  expect(board.fallback).toBeUndefined();
  expect(board.verdict.outcome).toBe('public_failed');
  for (const row of [independent, council]) {
    expect(row.fallback).toEqual({ seat: 2, original: { pass: false, publicPass: false, outcome: 'public_failed' } });
    expect(row.verdict).toEqual(row.members[1].revised);
    expect(row.verdict.pass).toBe(true);
  }
  expect(report.strategies.council.selection).toMatchObject({ publicFailures: 1,
    publicFallbackUsed: 1, publicFallbackPassed: 1, originalPassed: 0, applicable: 1, fallbackPassed: 1 });
  expect(report.strategies.board.selection).toMatchObject({ publicFailures: 1, publicFallbackUsed: 0 });
  expect(report.strategies.solo.selection).not.toHaveProperty('publicFailures');
  expect(report.trials[0].fallbacks.independent).toEqual({ seat: 2, originalOutcome: 'public_failed' });
  expect(report.bySeed[0].passed).toEqual({ solo: 0, independent: 1, council: 1, board: 0 });
  expect(report.strategies.council.team.missedBySynthesis).toBe(1);
  expect(report.comparisons[1]).toMatchObject({ losses: 1 });
  expect(grade).toHaveBeenCalledTimes(12);
});

test.each([wrong, regression])('private failures cannot trigger or steer public selection (%s)', async failed => {
  const { rows, report } = await sample([right, right, right,
    failed, right, publicFail, right, right, failed, publicFail, right, invalid]);
  const [, independent, council, board] = rows;
  expect(independent.fallback.seat).toBe(1);
  expect(independent.verdict).toMatchObject({ publicPass: true, pass: false });
  expect(report.strategies.independent.selection).toMatchObject({ publicFallbackUsed: 1, publicFallbackPassed: 0 });
  expect(council.fallback).toBeUndefined();
  expect(council.verdict.pass).toBe(false);
  // An inapplicable synthesis keeps the v4 rule, without cascading to a second choice.
  expect(board.fallback.seat).toBe(1);
  expect(board.verdict.outcome).toBe('public_failed');
  expect(report.strategies.board.selection).toMatchObject({ publicFallbackUsed: 0, fallbackUsed: 1 });
});

test('selection validation rejects a skipped public pass, missing evidence or altered public result', async () => {
  const { plan, rows } = await sample([right, right, right, wrong, right, publicFail]);
  for (const change of [
    row => { row.fallback.seat = 2; row.verdict = row.members[1].revised; },
    row => { row.fallback.original.publicPass = true; },
    row => { delete row.members[0].revised.publicPass; },
    row => { row.members[0].revised.publicPass = false; },
    row => { row.fallback.original.outcome = 'hidden_failed'; },
    row => { row.verdict = row.fallback.original; delete row.fallback; }
  ]) {
    const copy = structuredClone(rows);
    change(copy[1]);
    expect(() => summarize(plan, copy, false)).toThrow();
  }
  expect(() => summarize({ ...plan, publicFallback: 'any' }, rows, false)).toThrow(/protocol/);
  const { publicFallback, ...old } = plan;
  expect(() => summarize(old, rows, false)).toThrow(/protocol/);
  old.protocol = 'agentx.collaboration/v4';
  expect(() => summarize(old, rows, false)).toThrow(/fallback/);
  const original = structuredClone(rows);
  original[1].verdict = original[1].fallback.original;
  delete original[1].fallback;
  const historical = summarize(old, original, false);
  expect(historical.strategies.independent.selection).not.toHaveProperty('publicFailures');
  expect(historical.strategies.independent.passed).toBe(0);
  expect(() => summarize({ ...old, publicFallback }, original, false)).toThrow(/protocol/);
});

test.each([wrong, regression])('v6 skips the chair using only public passes, even for %s', async failed => {
  const { report, rows, grade, callModel } = await sample([right, right, right,
    failed, right, publicFail, right, invalid, publicFail, right], PROTOCOL);
  expect(rows.map(row => row.directSeat)).toEqual([undefined, 1, 2, undefined]);
  expect(rows[1].verdict).toEqual(rows[1].members[0].revised);
  expect(rows[1].verdict.pass).toBe(false);
  expect(rows[2].verdict.pass).toBe(true);
  expect(rows[3].calls.at(-1)).toMatchObject({ phase: 'synthesis', seed: 105 });
  expect(rows[3].verdict.pass).toBe(true);
  expect(grade).toHaveBeenCalledTimes(10);
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/publicPass|public_failed|regression_failed/);
  expect(report.execution).toMatchObject({ calls: 10, skippedSyntheses: 2, reusedDrafts: 4, outputTokens: 20 });
  expect(report.trials[0].directSeats).toEqual({ independent: 1, council: 2 });
  expect(report.strategies.independent.selection).toMatchObject({ directUsed: 1, directPassed: 0, syntheses: 0 });
  expect(report.strategies.independent.team.missedBySynthesis).toBe(0);
  expect(report.strategies.board.team.solvedBySynthesis).toBe(1);
  expect(report.comparisons[0].matchingChairInputs).toBe(0);
});

test('v6 asks a chair only when necessary, retains patch fallback and reports the selected patch', async () => {
  const { rows, report } = await sample([right, right, right,
    right, invalid, publicFail, invalid, invalid, null, invalid, publicFail], PROTOCOL);
  expect(report.trials[0].patches.independent).toBe('applies');
  expect(rows[2].fallback.seat).toBe(1);
  expect(rows[2].verdict.outcome).toBe('public_failed');
  expect(rows[3].fallback).toBeUndefined();
  expect(report.execution.calls).toBe(11);
});

test('v6 checks the exact skipped call, evidence, seat, grade, protocol and budget', async () => {
  const { plan, rows } = await sample([right, right, right, wrong, right, right, right, right, right], PROTOCOL);
  for (const change of [
    row => { row.directSeat = 2; row.verdict = row.members[1].revised; },
    row => { delete row.directSeat; },
    row => { delete row.members[0].revised.publicPass; },
    row => { row.verdict = row.members[1].revised; },
    row => { row.fallback = { seat: 1 }; },
    row => { row.calls.pop(); }
  ]) {
    const copy = structuredClone(rows);
    change(copy[1]);
    expect(() => summarize(plan, copy, false)).toThrow();
  }
  expect(() => summarize({ ...plan, revisionPriority: undefined }, rows, false)).toThrow(/protocol/);
  expect(() => summarize({ ...plan, calls: 9 }, rows, false)).toThrow(/totals/);
  expect(() => summarize({ ...plan, maxGeneratedTokens: 1 }, rows, false)).toThrow(/totals/);
  const v5 = await sample([right, right, right, right, right, right]);
  expect(() => summarize(plan, v5.rows, false)).toThrow(/priority/);
});
