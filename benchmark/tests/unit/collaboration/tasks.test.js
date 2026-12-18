'use strict';

// Keep the fixture and git-apply path real. Simulate sandbox outcomes so that
// a machine without Bubblewrap still exercises the fail-closed behavior.
jest.mock('../../../../shared/sandboxVerify', () => ({ sandboxVerify: jest.fn() }));
const { sandboxVerify } = require('../../../../shared/sandboxVerify');
const { loadTasks, verifyReferences } = require('../../../src/services/collaboration/tasks');
const { prepareEvaluation } = require('../../../src/services/collaboration/plan');
const { runEvaluation } = require('../../../src/services/collaboration/evaluation');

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
  expect(sandboxVerify.mock.calls.length).toBeGreaterThanOrEqual(32);
});
