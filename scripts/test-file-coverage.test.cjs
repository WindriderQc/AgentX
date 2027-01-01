'use strict';

// Every tracked test file is run by CI, or NOT_RUN_IN_CI says why it is not.
// A test file added without a launcher fails here until one of the two is true.
const test = require('node:test');
const assert = require('node:assert/strict');
const { coverage, trackedFiles, workflowCommands, commandFiles, NOT_RUN_IN_CI } = require('./test-file-coverage.cjs');

let tracked = null;
let unavailable = null;
try { tracked = trackedFiles(); } catch (error) { unavailable = error.message; }
// An exported tree has no Git index to list tracked files from; CI always has one.
const skip = !tracked && !process.env.CI ? `no Git checkout: ${unavailable}` : false;

const files = (command, cwd, testFiles, others = []) => commandFiles(command, cwd,
  { files: testFiles, tracked: new Set([...testFiles, ...others]), visited: new Set() }).sort();

test('CI runs every tracked test file, or the reason it stays out is recorded', { skip }, () => {
  assert.ok(tracked, unavailable);
  const { testFiles, covered, uncovered } = coverage({ tracked });
  assert.ok(testFiles.length > 1000, 'the tracked test files are listed');
  assert.ok(covered.size > 1000, 'the launchers of .github/workflows/ci.yml could not be read: see workflowCommands');
  const unlisted = uncovered.filter(file => !NOT_RUN_IN_CI[file]);
  assert.deepEqual(unlisted, [], [
    `${unlisted.length} tracked test file(s) are run by no CI launcher:`,
    ...unlisted.slice(0, 40).map(file => `  ${file}`),
    'Add each to the launcher that fits: scripts/test-native-tools.cjs, the test:shared or',
    'test:integrations list in package.json, or a discover line of .github/workflows/ci.yml.',
    'If CI cannot run a file, record why in NOT_RUN_IN_CI (scripts/test-file-coverage.cjs).'
  ].join('\n'));
});

test('a recorded exception is still a tracked test file that CI does not run', { skip }, () => {
  assert.ok(tracked, unavailable);
  const { uncovered } = coverage({ tracked });
  for (const [file, reason] of Object.entries(NOT_RUN_IN_CI)) {
    assert.ok(uncovered.includes(file), `${file} is now run by CI or no longer tracked: remove it from NOT_RUN_IN_CI`);
    assert.ok(reason.length > 20, `${file} needs its reason`);
  }
});

test('a test file no launcher names is reported', { skip }, () => {
  assert.ok(tracked, unavailable);
  const added = [
    'integrations/nowhere/test/new.test.js',
    'integrations/photo-import/test/unlisted.test.cjs',
    'integrations/ecosystem/not_a_package/test_new.py',
    'benchmark/tests/unit/new.test.cjs',
    'core/src/services/new.test.js',
    'core/surfaces/household/test/new.test.ts'
  ];
  const { uncovered } = coverage({ tracked: [...tracked, ...added] });
  for (const file of added) assert.ok(uncovered.includes(file), file);
});

test('workflow commands keep their working directory, one per matrix service', () => {
  const commands = workflowCommands([
    'jobs:',
    '  tests:',
    '    strategy:',
    '      matrix:',
    '        service: [benchmark, rag]',
    '    steps:',
    '      - uses: actions/checkout@v7',
    '      - if: steps.scope.outputs.run == \'true\'',
    '        run: npm test -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}',
    '        working-directory: ${{ matrix.service }}',
    '  python:',
    '    steps:',
    '      - run: |',
    '          python3 -m unittest discover -s integrations/google -p \'test_*.py\'',
    '          node --test tests/voice-audio.test.cjs',
    '        working-directory: integrations/voix',
    '      - run: node scripts/ci-scope.cjs'
  ].join('\n'));
  assert.deepEqual(commands, [
    { cwd: 'benchmark', command: 'npm test -- --shard=${{matrix.shard}}/${{strategy.job-total}}' },
    { cwd: 'rag', command: 'npm test -- --shard=${{matrix.shard}}/${{strategy.job-total}}' },
    { cwd: 'integrations/voix', command: "python3 -m unittest discover -s integrations/google -p 'test_*.py'" },
    { cwd: 'integrations/voix', command: 'node --test tests/voice-audio.test.cjs' },
    { cwd: '.', command: 'node scripts/ci-scope.cjs' }
  ]);
});

test('node --test runs the files and globs it is given, from its working directory', () => {
  const tests = ['a/test/one.test.js', 'a/test/two.test.js', 'a/test/deep/three.test.js', 'b/four.test.mjs'];
  assert.deepEqual(files('node --test test/one.test.js', 'a', tests), ['a/test/one.test.js']);
  assert.deepEqual(files('node --test --test-concurrency=1 a/test/*.test.js b/*.test.mjs', '.', tests),
    ['a/test/one.test.js', 'a/test/two.test.js', 'b/four.test.mjs']);
  assert.deepEqual(files('node --test', 'a', tests), ['a/test/deep/three.test.js', 'a/test/one.test.js', 'a/test/two.test.js']);
  assert.deepEqual(files('node --check a/test/one.test.js && node a/test/two.test.js', '.', tests), []);
  assert.deepEqual(files('CI=true node --test b/four.test.mjs', '.', tests), ['b/four.test.mjs']);
});

test('unittest discovery enters packages only and matches its pattern', () => {
  const tests = ['x/test_top.py', 'x/pkg/test_in.py', 'x/plain/test_out.py', 'x/with-dash/test_out.py', 'x/tests_helper.py', 'x/testing.py'];
  const packages = ['x/pkg/__init__.py', 'x/with-dash/__init__.py'];
  assert.deepEqual(files("python3 -m unittest discover -s x -p 'test_*.py'", '.', tests, packages), ['x/pkg/test_in.py', 'x/test_top.py']);
  assert.deepEqual(files('python3 -m unittest discover -s x -v', '.', tests, packages),
    ['x/pkg/test_in.py', 'x/test_top.py', 'x/testing.py', 'x/tests_helper.py']);
  assert.deepEqual(files("python3 -m unittest $(ls x/test_*.py | sed 's#/#.#g')", '.', tests, packages), ['x/test_top.py']);
});

test('Jest and the surface launcher select files as their configuration does', () => {
  const tests = ['core/tests/unit/a.test.js', 'core/src/b.test.js', 'core/tests/unit/c.test.cjs',
    'rag/tests/unit/d.test.js', 'rag/src/e.test.js', 'rag/tests/f.test.mjs',
    'core/surfaces/diskx/test/g.test.js', 'core/surfaces/diskx/test/fixtures/h.js', 'core/surfaces/unknown/test/i.test.js'];
  assert.deepEqual(files('npm test -- --maxWorkers=2', 'core', tests), ['core/tests/unit/a.test.js']);
  assert.deepEqual(files('npm test -- --runInBand', 'rag', tests), ['rag/src/e.test.js', 'rag/tests/unit/d.test.js']);
  assert.deepEqual(files('node scripts/run-surface-tests.js', 'core', tests), ['core/surfaces/diskx/test/g.test.js']);
  assert.deepEqual(files('npm --prefix core test', '.', tests), ['core/tests/unit/a.test.js']);
  assert.deepEqual(files('npm ci --prefix core && npm run build --if-present --prefix core', '.', tests), []);
});
