'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scope, runsJob, CORE_ASSET_CONSUMERS } = require('./ci-scope.cjs');

const sorted = set => [...set].sort();

test('documentation-only changes run nothing', () => {
  const result = scope(['docs/STATUS.md', 'core/README.md']);
  assert.deepEqual(sorted(result.services), []);
  assert.equal(result.compose, false);
  assert.equal(result.codingOnly, false);
});

test('a service change runs only that service', () => {
  const result = scope(['benchmark/src/services/x.js', 'benchmark/tests/x.test.js']);
  assert.deepEqual(sorted(result.services), ['benchmark']);
  assert.equal(result.compose, false);
});

test('integrations and skills are tested with core', () => {
  assert.deepEqual(sorted(scope(['integrations/coding/a.py']).services), ['core']);
  assert.deepEqual(sorted(scope(['skills/x/SKILL.js']).services), ['core']);
});

test('shared or root changes run every service and compose', () => {
  for (const file of ['shared/embeddingModels.js', 'scripts/runtime-lease.js']) {
    const result = scope([file]);
    assert.deepEqual(sorted(result.services), ['benchmark', 'core', 'data', 'rag'], file);
    assert.equal(result.compose, true, file);
  }
});

test('runtime packaging changes run compose', () => {
  assert.equal(scope(['core/Dockerfile']).compose, true);
  assert.equal(scope(['core/package-lock.json']).compose, true);
  assert.equal(scope(['docker-compose.yml']).compose, true);
  assert.equal(scope(['core/src/app.js']).compose, false);
});

test('core assets copied into Benchmark and RAG images run those services and compose', () => {
  for (const file of [
    'core/views/partials/x.ejs',
    'core/views/layouts/main.ejs',
    'core/src/frontend/shared-utils.js',
    'core/src/frontend/shared-tokens.css',
    'core/public/css/platform-chrome.css',
    'core/public/js/utils/toast.js'
  ]) {
    const result = scope([file]);
    assert.deepEqual(sorted(result.services), ['benchmark', 'core', 'rag'], file);
    assert.equal(result.compose, true, file);
  }
});

test('core files not copied into Benchmark or RAG stay core only', () => {
  for (const file of ['core/public/js/utils/not-shipped.js', 'core/views/pages/x.ejs', 'core/src/frontend/signal-evidence.js', 'core/views/partials-old/x.ejs']) {
    const result = scope([file]);
    assert.deepEqual(sorted(result.services), ['core'], file);
    assert.equal(result.compose, false, file);
  }
});

test('core asset sources are read from both Dockerfiles', () => {
  for (const { service, sources } of CORE_ASSET_CONSUMERS) {
    assert.ok(sources.includes('core/views/partials'), service);
    assert.ok(sources.includes('core/public/js/utils/polling-controller.js'), service);
  }
});

test('Core consumes Markdown instructions and vault templates', () => {
  for (const file of ['skills/agentx/references/artx.md', 'skills/agentx/SKILL.md', 'config/obsidian-vault/Templates/Plante.md']) {
    assert.ok(scope([file]).services.has('core'), file);
  }
});

test('the prepared weather journey covers both services and shared contracts', () => {
  for (const file of ['core/src/app.js', 'data/services/livedata/ecCityPage.js', 'shared/contracts.js',
    'test/prepared-weather-journey.test.cjs']) assert.equal(runsJob('core', scope([file]), 'core-surfaces'), true, file);
  for (const file of ['docs/README.md', 'rag/routes/rag.js']) assert.equal(runsJob('core', scope([file]), 'core-surfaces'), false, file);
  const data = scope(['data/services/livedata/ecCityPage.js']);
  assert.equal(runsJob('core', data, 'core-jest'), false);
  assert.equal(runsJob('data', data, 'tests'), true);
  assert.match(require('../package.json').scripts['setup:integrations'], /npm ci --prefix data/);
  assert.match(require('../package.json').scripts['test:integrations'], /node --test test\/prepared-weather-journey\.test\.cjs/);
});

test('a merge to main runs every job: the workflow starts on that push and the scope has no base', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /^ {2}push:\r?\n {4}branches: \[main\]\r?$/m);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-scope-'));
  try {
    for (const [job, workflowJob] of [
      ['core', 'core-jest'], ['core', 'core-surfaces'], ['core', 'core-python'],
      ['benchmark', 'tests'], ['rag', 'tests'], ['data', 'tests'], ['compose', 'compose']
    ]) {
      const output = path.join(directory, `${job}-${workflowJob}`);
      execFileSync(process.execPath, [path.join(__dirname, 'ci-scope.cjs')], {
        env: { ...process.env, CI_SCOPE_JOB: job, GITHUB_JOB: workflowJob, CI_SCOPE_BASE: '', GITHUB_OUTPUT: output }, stdio: 'ignore'
      });
      assert.equal(fs.readFileSync(output, 'utf8'), 'run=true\ncoding_only=false\n', workflowJob);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const VERIFICATION_PATCH = [
  'integrations/coding/coding_verification.py',
  'integrations/coding/tests/test_coding_verification.py'
];

test('verified internal coding-only changes run dispatcher Python, not other Core jobs', () => {
  for (const files of [
    VERIFICATION_PATCH,
    ['integrations/coding/coding_deadline.py', 'integrations/coding/tests/test_coding_runtime.py'],
    ['integrations/coding/tests/test_new.py'],
    [...VERIFICATION_PATCH, 'docs/README.md']
  ]) {
    const result = scope(files);
    assert.equal(result.codingOnly, true, files.join(', '));
    assert.deepEqual(sorted(result.services), ['core']);
    assert.equal(result.compose, false);
    assert.equal(runsJob('core', result, 'core-python'), true);
    assert.equal(runsJob('core', result, 'core-jest'), false);
    assert.equal(runsJob('core', result, 'core-surfaces'), false);
    assert.equal(runsJob('core', result, 'future-core-job'), true);
    for (const other of ['benchmark', 'rag', 'data', 'compose']) assert.equal(runsJob(other, result, 'tests'), false);
  }
});

test('mixed, new helpers, nested fixtures and external contracts retain broad jobs', () => {
  for (const file of [
    'integrations/coding/coding_new_helper.py',
    'integrations/coding/coding_run.py',
    'integrations/coding/tests/helpers.py',
    'integrations/coding/tests/subdir/test_new.py',
    'integrations/coding/schedule_ui_profile.json',
    'integrations/coding/dsh-studio.sh',
    'integrations/coding/coding_dispatch_control.py',
    'core/jest.coding.config.js',
    'core/src/services/pipelineCodingReadiness.js',
    'core/integrations/runtime-bridges/test/coding-dispatch-control.test.js',
    'integrations/voix/runner.py',
    'skills/agentx/references/ops.md',
    'benchmark/src/service.js',
    'data/src/service.js',
    'shared/contracts.js',
    'unclassified.file'
  ]) {
    const result = scope([...VERIFICATION_PATCH, file]);
    assert.equal(result.codingOnly, false, file);
    for (const job of ['core-jest', 'core-surfaces', 'core-python']) assert.equal(runsJob('core', result, job), true, file);
  }
});

test('representative job matrix preserves existing non-coding selections', () => {
  const jobs = [
    ['core', 'core-jest'], ['core', 'core-surfaces'], ['core', 'core-python'],
    ['benchmark', 'tests'], ['rag', 'tests'], ['data', 'tests'], ['compose', 'compose']
  ];
  for (const [files, expected] of [
    [['docs/a.md'], [false, false, false, false, false, false, false]],
    [['core/src/app.js'], [true, true, true, false, false, false, false]],
    [['data/src/app.js'], [false, true, false, false, false, true, false]],
    [['benchmark/src/app.js'], [false, false, false, true, false, false, false]],
    [['skills/agentx/references/ops.md'], [true, true, true, false, false, false, false]],
    [['shared/contracts.js'], [true, true, true, true, true, true, true]],
    [VERIFICATION_PATCH, [false, false, true, false, false, false, false]]
  ]) {
    const result = scope(files);
    assert.deepEqual(jobs.map(([service, job]) => runsJob(service, result, job)), expected, files.join(', '));
  }
});

test('coding-only Python step guards preserve dispatcher and top-level coding discovery', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  const python = workflow.split(/^  core-python:\s*$/m)[1].split(/^  core:\s*$/m)[0];
  const codingSteps = python.match(/- if: steps\.scope\.outputs\.run == 'true'\s+run: python3 -m unittest discover -s integrations\/coding[^\n]*/g);
  assert.equal(codingSteps.length, 2);
  assert.match(codingSteps.join('\n'), /discover -s integrations\/coding\/tests -v/);
  assert.match(python, /- if: steps\.scope\.outputs\.run == 'true'\s+uses: actions\/setup-node@/);
  assert.match(python, /coding_only != 'true'\s+run: python3 -m unittest discover -s integrations\/voix/);
  assert.match(python, /coding_only != 'true'\s+run: \|\s+python3 -m venv/);
  assert.match(python, /coding_only != 'true'\s+run: \|\s+python3 -m unittest discover -s integrations\/local-images/);
  assert.match(workflow, /needs: \[core-jest, core-surfaces, core-python\]/);
  assert.match(workflow, /name: tests \(core\)/);
});

test('actual PR diff CLI selects the lane but a rename from an unknown file stays broad', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-scope-diff-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
    const file = VERIFICATION_PATCH[0];
    const fullPath = path.join(directory, file);
    const unknown = 'integrations/coding/unreviewed.py';
    git('init', '-q');
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, 'before');
    fs.writeFileSync(path.join(directory, unknown), 'unreviewed');
    git('add', '.'); commit('base');
    const base = git('rev-parse', 'HEAD');
    fs.writeFileSync(fullPath, 'after');
    git('add', '.'); commit('verification edit');
    const edited = git('rev-parse', 'HEAD');
    const run = (base, job) => {
      const output = path.join(directory, 'scope-output');
      fs.writeFileSync(output, '');
      execFileSync(process.execPath, [path.join(__dirname, 'ci-scope.cjs')], {
        cwd: directory,
        env: { ...process.env, CI_SCOPE_JOB: 'core', GITHUB_JOB: job, CI_SCOPE_BASE: base, GITHUB_OUTPUT: output },
        stdio: 'ignore'
      });
      return fs.readFileSync(output, 'utf8');
    };
    assert.equal(run(base, 'core-python'), 'run=true\ncoding_only=true\n');
    assert.equal(run(base, 'core-jest'), 'run=false\ncoding_only=true\n');
    const target = 'integrations/coding/tests/test_new.py';
    fs.mkdirSync(path.dirname(path.join(directory, target)), { recursive: true });
    git('mv', unknown, target); commit('mixed rename');
    assert.equal(run(edited, 'core-jest'), 'run=true\ncoding_only=false\n');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
