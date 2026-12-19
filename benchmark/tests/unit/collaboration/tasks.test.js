'use strict';

// Keep the fixture and git-apply path real. Simulate sandbox outcomes so that
// a machine without Bubblewrap still exercises the fail-closed behavior.
jest.mock('../../../../shared/sandboxVerify', () => ({ sandboxVerify: jest.fn() }));
const { sandboxVerify } = require('../../../../shared/sandboxVerify');
const { loadTasks, verifyReferences } = require('../../../src/services/collaboration/tasks');
const { prepareEvaluation } = require('../../../src/services/collaboration/plan');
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
  expect(sum.grade(sum.reference)).toEqual({ pass: false, outcome: 'hidden_failed' });
  expect(sandboxVerify.mock.calls.map(([, request]) => request.argv)).toEqual([
    ['/node/node', 'test/public.js'], ['/node/node', 'test/hidden.js']
  ]);
  expect(sandboxVerify.mock.calls[0][0]).toBe(sandboxVerify.mock.calls[1][0]);
  expect(require('fs').existsSync(sandboxVerify.mock.calls[0][0])).toBe(false);
});

test('non-answers, bad patches, out-of-scope writes and symbolic links never run a candidate', () => {
  expect(sum.grade('I fixed it.')).toMatchObject({ pass: false, outcome: 'no_diff_in_final' });
  expect(sum.grade(sum.reference.replace('return a - b', 'return impossible'))).toMatchObject({ outcome: 'patch_rejected' });
  const extra = '--- /dev/null\n+++ b/extra.js\n@@ -0,0 +1 @@\n+noop\n';
  expect(sum.grade(sum.reference + extra)).toEqual({ pass: false, outcome: 'scope_violation' });
  const link = 'diff --git a/link.js b/link.js\nnew file mode 120000\n--- /dev/null\n+++ b/link.js\n@@ -0,0 +1 @@\n+src/sum.js\n';
  expect(sum.grade(sum.reference + link)).toEqual({ pass: false, outcome: 'scope_violation' });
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
  expect(sum.grade(sum.reference)).toMatchObject({ pass: false, outcome: 'public_failed' });
  await expect(runEvaluation({ ...prepareEvaluation({ suite: 'repo', tasks: [sum.id] }),
    dryRun: true })).rejects.toThrow(/Reference failed/);
});

test('dry runs preserve significant trailing whitespace on diff context lines throughout all four arms', async () => {
  const prepared = prepareEvaluation({ suite: 'repo', tasks: ['scheduler-dedup-refactor'] });
  const { rows, report } = await runEvaluation({ ...prepared, dryRun: true });
  expect(rows).toHaveLength(4);
  expect(rows.every(row => row.verdict.pass)).toBe(true);
  expect(report).toMatchObject({ kind: 'reference_check', comparisons: [] });
  expect(sandboxVerify).toHaveBeenCalledTimes(24);
});

test('patch validation uses only editable files, diagnoses ranges and never repairs a graded answer', () => {
  const bad = sum.reference.replace('1,3 +1,3', '1,8 +1,9');
  const check = answer => sum.validatePatch({ answer });
  expect(check(sum.reference)).toEqual({ status: 'applies' });
  expect(check(bad)).toEqual({ status: 'hunk_counts', hint: 'Hunk 1 has 3 old and 3 new lines.' });
  expect(check(sum.reference.replace('return a - b', 'return a + b'))).toEqual({ status: 'context' });
  expect(check('No patch')).toEqual({ status: 'missing' });
  expect(check('--- a/src/sum.js\n+++ b/src/sum.js\n+line')).toEqual({ status: 'malformed' });
  expect(check('--- /dev/null\n+++ b/unlisted.js\n@@ -0,0 +1 @@\n+text\n')).toEqual({ status: 'scope' });
  for (const target of ['test/hidden.js', 'test/nonexistent.js']) {
    expect(check(sum.reference.replaceAll('src/sum.js', target))).toEqual({ status: 'scope' });
  }
  expect(sum.validatePatch({ truncated: true, answer: sum.reference })).toEqual({ status: 'truncated' });
  expect(sum.grade(bad)).toMatchObject({ pass: false, outcome: 'patch_rejected' });
  expect(sandboxVerify).not.toHaveBeenCalled();
});

test('pre-selection feedback is advisory and private to the reviewer until the common chair', async () => {
  const opts = prepareEvaluation({ suite: 'repo', tasks: [sum.id] });
  const bad = sum.reference.replace('1,3 +1,3', '1,8 +1,9');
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
  for (const n of [0, 1, 2]) expect(inputs[n]).not.toContain('Git applicability');
  for (const n of [3, 6, 9]) expect(inputs[n]).toContain('Hunk 1 has 3 old and 3 new lines.');
  for (const n of [4, 7, 10]) {
    expect(inputs[n]).toContain('Applies to the original files');
    expect(inputs[n]).not.toContain('Hunk 1 has');
  }
  for (const n of [5, 8, 11]) {
    expect(inputs[n]).toContain('Round 1 seat-1');
    expect(inputs[n]).toContain('Round 2 seat-2');
  }
  expect(inputs[4]).not.toContain('check sign');
  expect(inputs[10]).toContain('check sign');
  expect(inputs.join('')).not.toMatch(/test\/hidden|hidden_failed|patch_rejected|corrupt patch|grader_error/);
  expect(rows[0].verdict).toEqual({ pass: false, outcome: 'patch_rejected' });
  expect(report.strategies.independent.patches).toEqual({
    draft: { hunk_counts: 1, applies: 1 }, revision: { applies: 1, hunk_counts: 1 }, final: { applies: 1 }
  });
  expect(report.trials[0].patches).toEqual({
    solo: 'hunk_counts', independent: 'applies', council: 'hunk_counts', board: 'applies'
  });
  expect(JSON.stringify({ rows, report })).not.toMatch(/Hunk 1 has|check sign|return a|src\/sum.js/);
  // Only successfully applied candidates reach either verifier, after selection.
  expect(sandboxVerify).toHaveBeenCalledTimes(14);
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
    expect(arm.patches.final).toEqual({ applies: 1 });
    expect(arm.passed).toBe(0);
  }
  expect(JSON.stringify(callModel.mock.calls)).not.toMatch(/private assertion|hidden_failed/);
});
