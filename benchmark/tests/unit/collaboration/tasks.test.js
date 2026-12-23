'use strict';

// Keep the fixture and git-apply path real. Simulate sandbox outcomes so that
// a machine without Bubblewrap still exercises the fail-closed behavior.
jest.mock('../../../../shared/sandboxVerify', () => ({ sandboxVerify: jest.fn() }));
const { sandboxVerify } = require('../../../../shared/sandboxVerify');
const { loadTasks, verifyReferences } = require('../../../src/services/collaboration/tasks');
const { prepareEvaluation, V5 } = require('../../../src/services/collaboration/plan');
const { runEvaluation } = require('../../../src/services/collaboration/evaluation');
const { summarize } = require('../../../src/services/collaboration/report');

const [sum] = loadTasks('repo', ['sum-sign']);
const passed = { pass: true, code: 'PASSED', output: '' };
beforeEach(() => sandboxVerify.mockReset().mockReturnValue(passed));

test('only one exact integer passes, even when a guess contains the reference number', () => {
  const [task] = loadTasks('math', ['remainder-of-a-large-power']);
  expect(task.grade(' 1982\n')).toEqual({ pass: true, outcome: 'pass' });
  for (const guess of ['1982 or 1983', '1982 0', '-1982', '1982.0', 'The answer is 1982', '']) {
    expect(task.grade(guess)).toEqual({ pass: false, outcome: 'incorrect_number' });
  }
});

test('a repository repair needs both executable verdicts inside the isolated checkout', () => {
  expect(sum.question).not.toContain('sum(-1, 1)');
  expect(sum.question).not.toContain(sum.reference);
  sandboxVerify.mockReturnValueOnce(passed).mockReturnValueOnce({
    pass: false, code: 'VERIFICATION_FAILED', output: 'hidden FAIL'
  });
  expect(sum.grade(sum.reference)).toEqual({ pass: false, outcome: 'hidden_failed', publicPass: true });
  expect(sandboxVerify.mock.calls.map(([, request]) => request.argv)).toEqual([
    ['/node/node', 'test/public.js'], ['/node/node', 'test/hidden.js']
  ]);
  expect(sandboxVerify.mock.calls[0][0]).toBe(sandboxVerify.mock.calls[1][0]);
  expect(require('fs').existsSync(sandboxVerify.mock.calls[0][0])).toBe(false);
});

test('non-answers, bad patches, out-of-scope writes and symbolic links never run a candidate', () => {
  expect(sum.grade('I fixed it.')).toMatchObject({ pass: false, outcome: 'patch_rejected' });
  expect(sum.grade(sum.reference.replace(' 1 4', ' 1 91'))).toMatchObject({ outcome: 'patch_rejected' });
  const extra = '\nREPLACE extra.js 1 1\nnoop\nEND';
  expect(sum.grade(sum.reference + extra)).toEqual({ pass: false, outcome: 'scope_violation' });
  const link = 'diff --git a/link.js b/link.js\nnew file mode 120000\n--- /dev/null\n+++ b/link.js\n@@ -0,0 +1 @@\n+src/sum.js\n';
  expect(sum.grade(sum.reference + link)).toEqual({ pass: false, outcome: 'patch_rejected' });
  expect(sandboxVerify).not.toHaveBeenCalled();
});

test.each([
  { code: 'ENOENT' }, { code: 'EACCES' }, { code: 'VERIFICATION_FAILED', output: 'bwrap: unavailable' }
])('isolation failure aborts verification and never falls back to the host (%p)', failure => {
  sandboxVerify.mockReturnValue({ pass: false, ...failure });
  expect(() => verifyReferences([sum])).toThrow(/Isolated verifier unavailable/);
  expect(sandboxVerify).toHaveBeenCalledTimes(1);
});

test('a candidate test timeout cannot pass, and a bad reference invalidates a dry run', async () => {
  sandboxVerify.mockReturnValue({ pass: false, code: 'ETIMEDOUT', output: '' });
  expect(sum.grade(sum.reference)).toMatchObject({ pass: false, outcome: 'public_failed', publicPass: false });
  await expect(runEvaluation({ ...prepareEvaluation({ suite: 'repo', tasks: [sum.id] }),
    dryRun: true })).rejects.toThrow(/Reference failed/);
});

test('dry runs preserve significant trailing whitespace on diff context lines throughout all four arms', async () => {
  const prepared = prepareEvaluation({ suite: 'repo', tasks: ['scheduler-dedup-refactor'] });
  const { rows, report } = await runEvaluation({ ...prepared, dryRun: true });
  expect(rows).toHaveLength(4);
  expect(rows.every(row => row.verdict.pass)).toBe(true);
  expect(report).toMatchObject({ kind: 'reference_check', comparisons: [] });
  expect(sandboxVerify).toHaveBeenCalledTimes(18);
});

test('only editable locations become candidate patches, even when paths refer to real withheld files', () => {
  const check = answer => sum.validatePatch({ answer });
  expect(sum.question).toContain('2|  return a - b;');
  expect(check(sum.reference)).toMatchObject({ status: 'applies' });
  expect(check('')).toEqual({ status: 'missing' });
  expect(check('--- a/src/sum.js\n+++ b/src/sum.js\n+line')).toEqual({ status: 'malformed' });
  for (const target of ['test/hidden.js', 'test/nonexistent.js', '../src/sum.js', 'src/../src/sum.js']) {
    expect(check(sum.reference.replaceAll('src/sum.js', target))).toEqual({ status: 'scope' });
  }
  expect(sum.validatePatch({ truncated: true, answer: sum.reference })).toEqual({ status: 'truncated' });
  expect(sandboxVerify).not.toHaveBeenCalled();
});

test('pre-selection feedback is advisory and private to the reviewer until the common chair', async () => {
  const opts = prepareEvaluation({ suite: 'repo', tasks: [sum.id] }, V5);
  const bad = sum.reference.replace(' 1 4', ' 1 14');
  const inputs = [];
  const answers = [
    bad,
    'CHECK: check sign\n' + bad, 'CHECK: example\n' + sum.reference,
    sum.reference, bad, sum.reference,
    bad, sum.reference, bad,
    sum.reference, sum.reference, sum.reference
  ];
  const callModel = async ({ messages }) => {
    inputs.push(JSON.stringify(messages));
    return { content: answers.shift(), doneReason: 'stop', metrics: { evalCount: 4, promptEvalCount: 20 } };
  };
  const { rows, report } = await runEvaluation({ ...opts, callModel });
  expect(inputs).toHaveLength(12);
  for (const n of [1, 2]) {
    expect(inputs[n]).toContain('CHECK:');
    expect(inputs[n]).not.toContain('Return only REPLACE blocks');
    expect(inputs[n]).toBe(inputs[1]);
  }
  for (const n of [0, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    expect(inputs[n]).toContain('Return only REPLACE blocks');
    expect(inputs[n]).not.toContain('CHECK: double(4)');
  }
  for (const n of [0, 1, 2]) expect(inputs[n]).not.toContain('Git applicability');
  for (const n of [3, 6, 9]) expect(inputs[n]).toContain('Use valid inclusive line numbers');
  for (const n of [4, 7, 10]) {
    expect(inputs[n]).toContain('Applies to the original files');
    expect(inputs[n]).not.toContain('Use valid inclusive line numbers');
  }
  for (const n of [5, 8, 11]) {
    expect(inputs[n]).toContain('Round 1 seat-1');
    expect(inputs[n]).toContain('Round 2 seat-2');
  }
  expect(inputs[4]).not.toContain('check sign');
  expect(inputs[10]).toContain('check sign');
  expect(report.strategies.board.team).toMatchObject({ notesWritten: 2, notesWithApplicablePatch: 1 });
  expect(inputs.join('')).not.toMatch(/test\/hidden|hidden_failed|patch_rejected|corrupt patch|grader_error/);
  expect(rows[0].verdict).toEqual({ pass: false, outcome: 'patch_rejected' });
  expect(report.strategies.independent.patches).toEqual({
    draft: { range: 1, applies: 1 }, revision: { applies: 1, range: 1 }, final: { applies: 1 }
  });
  expect(report.trials[0].patches).toEqual({
    solo: 'range', independent: 'applies', council: 'range', board: 'applies'
  });
  expect(JSON.stringify({ rows, report })).not.toMatch(/Use valid inclusive line numbers|check sign|return a|src\/sum.js/);
  expect(rows[2].fallback).toEqual({ seat: 2, original: { pass: false, outcome: 'patch_rejected' } });
  expect(rows[2].verdict).toEqual({ pass: true, outcome: 'pass', publicPass: true });
  expect(report.trials[0].fallbacks).toEqual({ council: { seat: 2, originalOutcome: 'patch_rejected' } });
  expect(report.strategies.council.selection).toEqual({
    applicable: 1, originalPassed: 0, fallbackUsed: 1, fallbackPassed: 1,
    publicFailures: 0, publicFallbackUsed: 0, publicFallbackPassed: 0
  });
  expect(report.strategies.council.team.missedBySynthesis).toBe(1);
  // The selected revision is graded once, never resampled.
  expect(sandboxVerify).toHaveBeenCalledTimes(14);
  const { draftFormat, publicFallback, ...v3 } = opts.plan;
  expect(() => summarize(v3, rows, false)).toThrow(/protocol/);
  v3.protocol = 'agentx.collaboration/v3';
  const historical = summarize(v3, rows, false);
  expect(historical.strategies.board.team).not.toHaveProperty('notesWithApplicablePatch');
  expect(historical.strategies.council.selection).toEqual({
    applicable: 1, originalPassed: 0, fallbackUsed: 1, fallbackPassed: 1
  });
  expect(() => summarize({ ...v3, publicFallback }, rows, false)).toThrow(/protocol/);
  expect(() => summarize({ ...v3, draftFormat }, rows, false)).toThrow(/protocol/);
  rows[0].calls[0].patch = '__proto__';
  expect(() => summarize(opts.plan, rows, false)).toThrow(/protocol/);
});

test('an unexpected reference patch diagnostic aborts an offline check', async () => {
  const opts = prepareEvaluation({ suite: 'repo', tasks: [sum.id] });
  opts.tasks[0].validatePatch = () => ({ status: 'context' });
  await expect(runEvaluation({ ...opts, dryRun: true })).rejects.toThrow(/Reference failed/);
});

test('a successful format check cannot override a failing hidden test', async () => {
  sandboxVerify.mockImplementation((_root, { argv }) => argv[1] === 'test/public.js' ? passed :
    { pass: false, code: 'VERIFICATION_FAILED', output: 'private assertion' });
  const opts = prepareEvaluation({ suite: 'repo', tasks: [sum.id] });
  const callModel = jest.fn(async () => ({ content: sum.reference, metrics: { evalCount: 1 } }));
  const { report } = await runEvaluation({ ...opts, callModel });
  for (const arm of Object.values(report.strategies)) {
    if (arm.team) expect(arm.selection.directUsed).toBe(1);
    else expect(arm.patches.final).toEqual({ applies: 1 });
    expect(arm.passed).toBe(0);
  }
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/private assertion|hidden_failed/);
});

test('the isolated public test drives selection even if its first passing revision fails a withheld check', async () => {
  const prepared = prepareEvaluation({ suite: 'repo', tasks: [sum.id] }, V5);
  const right = sum.reference;
  const failsPublic = 'REPLACE src/sum.js 2 2\n  return 0;\nEND';
  const failsHidden = 'REPLACE src/sum.js 2 2\n  return b;\nEND';
  const proposals = [right, right, right, failsPublic, right, failsPublic,
    failsHidden, right, failsPublic, right, right, failsHidden];
  sandboxVerify.mockImplementation((dir, { argv }) => {
    const source = require('node:fs').readFileSync(dir + '/src/sum.js', 'utf8');
    const fail = argv[1] === 'test/public.js' ? source.includes('return 0;') : source.includes('return b;');
    return fail ? { pass: false, code: 'VERIFICATION_FAILED', output: 'private test output' } : passed;
  });
  const callModel = jest.fn(async () => ({ content: proposals.shift(), metrics: { evalCount: 5 } }));
  const { rows, report } = await runEvaluation({ ...prepared, callModel });
  expect(callModel).toHaveBeenCalledTimes(12);
  expect(sandboxVerify).toHaveBeenCalledTimes(24);
  expect(rows[1].fallback.seat).toBe(2);
  expect(rows[1].verdict.pass).toBe(true);
  expect(rows[2].fallback.seat).toBe(1);
  expect(rows[2].verdict).toEqual({ pass: false, outcome: 'hidden_failed', publicPass: true });
  expect(rows[3].fallback).toBeUndefined();
  expect(report.strategies.board.selection.publicFailures).toBe(0);
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/publicPass|private test output|_failed|test\/hidden/);
  expect(JSON.stringify({ rows, report })).not.toContain('private test output');
});
