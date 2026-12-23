'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeScratchRoot } = require('../../../src/services/qualification/calibrationProbes');
const { makeCompiler, numberedContext } = require('../../../src/services/collaboration/edits');
const { makePatchValidator } = require('../../../src/services/collaboration/patchValidation');
const { prepareEvaluation } = require('../../../src/services/collaboration/plan');

const files = [
  { path: 'two.js', content: 'a\nb\n\nc\nd  \n' },
  { path: 'one.js', content: 'X\nY' }
];

function applied(editable, diff) {
  const root = makeScratchRoot('edit-test-');
  try {
    for (const file of editable) fs.writeFileSync(path.join(root, file.path), file.content);
    execFileSync('git', ['apply', '--whitespace=nowarn', '-p1', '-'], { cwd: root, input: diff });
    return editable.map(file => fs.readFileSync(path.join(root, file.path), 'utf8'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('unordered edits are atomic and compile identically from the original line coordinates', () => {
  const edits = ['REPLACE one.js 2 2\nZ\nEND', 'REPLACE two.js 4 4\nEND', 'REPLACE two.js 1 1\nn\nm\nEND'];
  const validate = makePatchValidator(files);
  const result = validate({ answer: edits.join('\n') });
  expect(result.status).toBe('applies');
  expect(validate({ answer: edits.reverse().join('\n\n').replaceAll('\n', '\r\n') })).toEqual(result);
  expect(result.diff).toContain('@@ -1,5 +1,5 @@');
  expect(result.diff).toContain('\\ No newline at end of file');
  expect(applied(files, result.diff)).toEqual(['n\nm\nb\n\nd  \n', 'X\nZ']);
  const full = validate({ answer: 'REPLACE two.js 1 5\nn\nm\nb\n\nd  \nEND\nREPLACE one.js 1 2\nX\nZ\nEND' });
  expect(full.diff).toEqual(result.diff);
  expect(numberedContext({ editable: files }).editable[0].content).toBe('1|a\n2|b\n3|\n4|c\n5|d  ');
});

test.each([
  ['a\r\nb\r\n', 'REPLACE x 1 1\nX\nY\nEND', 'X\r\nY\r\nb\r\n'],
  ['a\nb', 'REPLACE x 2 2\nb\nc\nEND', 'a\nb\nc'],
  ['a\nb', 'REPLACE x 2 2\nEND', 'a'],
  ['a\n', 'REPLACE x 1 1\n\nEND', '\n'],
  ['a\n', 'REPLACE x 1 1\n  x  \n\nEND', '  x  \n\n'],
  ['a\n', 'REPLACE x 1 1\n--- a/y\n+++ b/y\n@@ -1 +1 @@\nEND', '--- a/y\n+++ b/y\n@@ -1 +1 @@\n'],
  ['a\nb', 'REPLACE x 1 1\né 🍐\nEND', 'é 🍐\nb']
])('Git applies exact replacement bytes for %j and %j', (content, answer, expected) => {
  const editable = [{ path: 'x', content }];
  const patch = makePatchValidator(editable)({ answer });
  expect(patch.status).toBe('applies');
  expect(applied(editable, patch.diff)).toEqual([expected]);
});

test.each([
  ['\n', 'missing'],
  ['REPLACE two.js 2 2\nb\nEND', 'unchanged'],
  ['REPLACE two.js 5 4\nz\nEND', 'range'],
  ['REPLACE two.js 3 9007199254740992\nz\nEND', 'range'],
  ['REPLACE two.js 0 1\nbad\nEND', 'malformed'],
  ['REPLACE two.js 2 2\nz\nEND\nextra instructions', 'malformed'],
  ['REPLACE two.js 2 2\nz', 'malformed'],
  ['REPLACE two.js 2 2\nz\nREPLACE two.js 3 4\nw\nEND', 'malformed'],
  ['REPLACE two.js 1 2\nz\nEND\nREPLACE two.js 2 2\nw\nEND', 'overlap'],
  ['REPLACE two.js 1 2\nz\nEND\nREPLACE ../two.js 1 1\nw\nEND', 'scope'],
  ['REPLACE two.js 1 2\nz\nEND\nREPLACE one.js 1 3\nw\nEND', 'range'],
  ['REPLACE two.js 2 2\nz\u0000\nEND', 'malformed'],
  ['REPLACE two.js 2 2\n\ud800\nEND', 'malformed'],
  ['REPLACE one.js 1 1\n' + 'a'.repeat(131072) + '\nEND', 'malformed']
])('invalid proposal %# produces no partial diff', (answer, status) => {
  expect(makeCompiler(files)({ answer })).toEqual({ status });
});

test('fixture paths cannot inject headers, repeat, or leave the editable tree', () => {
  for (const bad of ['../foo', 'x\n+++ b/y', '/tmp/test', 'two.js', '.git/config', 'x\\y']) {
    expect(() => makeCompiler([...files, { path: bad, content: 'x' }])).toThrow(/fixture path/);
  }
});

test('the edit policy is part of the plan only for repairs and never affects sampling or the call ceiling', () => {
  const { plan } = prepareEvaluation({ suite: 'repo', repeats: 5 });
  expect(plan).toMatchObject({ protocol: 'agentx.collaboration/v6', editFormat: 'line-replacements/v1',
    revisionPriority: 'first-public-passing-revision',
    draftFormat: 'check-then-replace/v1',
    fallback: 'first-applicable-revision', calls: 780, seeds: [101, 1101, 2101, 3101, 4101] });
  const math = prepareEvaluation({ suite: 'math', repeats: 5 }).plan;
  expect(math).not.toHaveProperty('fallback');
  expect(math).not.toHaveProperty('publicFallback');
  expect(math).not.toHaveProperty('revisionPriority');
  expect(math).not.toHaveProperty('editFormat');
  expect(math).not.toHaveProperty('draftFormat');
  expect(math.sampling).toEqual(plan.sampling);
});
