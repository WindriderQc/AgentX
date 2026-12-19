'use strict';

const { prepareEvaluation } = require('../../../src/services/collaboration/plan');
const { runEvaluation } = require('../../../src/services/collaboration/evaluation');
const { summarize } = require('../../../src/services/collaboration/report');
const { fallbackSeat } = require('../../../src/services/collaboration/selection');

const right = 'REPLACE src/sum.js 2 2\n  return a + b;\nEND';
const wrong = 'REPLACE src/sum.js 2 2\n  return b;\nEND';
const invalid = 'REPLACE src/sum.js 2 20\n  return b;\nEND';

async function sample(answers) {
  const prepared = prepareEvaluation({ suite: 'repo', tasks: ['sum-sign'] });
  const grade = jest.fn((answer, patch) => {
    if (patch.status !== 'applies') return { pass: false, outcome: 'patch_rejected' };
    return answer === right ? { pass: true, outcome: 'pass' } : { pass: false, outcome: 'hidden_failed' };
  });
  prepared.tasks[0].grade = grade;
  const callModel = jest.fn(async () => {
    const content = answers.shift();
    return { content: content ?? right, doneReason: content === null ? 'length' : 'stop',
      metrics: { evalCount: 2 } };
  });
  const result = await runEvaluation({ ...prepared, callModel });
  expect(answers).toEqual([]);
  expect(callModel).toHaveBeenCalledTimes(12);
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/hidden_failed|patch_rejected/);
  return { ...result, plan: prepared.plan, grade };
}

test('first applicable revision wins even when a later seat passes and the selected one fails', async () => {
  const { report, rows, grade } = await sample([invalid, right, right,
    wrong, right, invalid, right, wrong, invalid, right, right, wrong]);
  const [solo, independent, council, board] = rows;
  expect(solo.fallback).toBeUndefined();
  expect(independent.fallback).toMatchObject({ seat: 1, original: { outcome: 'patch_rejected' } });
  expect(independent.verdict).toEqual({ pass: false, outcome: 'hidden_failed' });
  expect(council.fallback.seat).toBe(1);
  expect(council.verdict.pass).toBe(true);
  expect(board.fallback).toBeUndefined();
  expect(board.verdict.outcome).toBe('hidden_failed');
  expect(grade).toHaveBeenCalledTimes(12);
  expect(report.strategies.independent.selection).toEqual({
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

test('selection needs only applicability even with four seats', () => {
  const calls = Array.from({ length: 4 }, (_, i) => ({
    phase: 'revision', seat: i + 1, patch: i > 1 ? 'applies' : 'malformed'
  }));
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'scope' }])).toBe(3);
  expect(fallbackSeat([...calls, { phase: 'synthesis', patch: 'applies' }])).toBeNull();
});
