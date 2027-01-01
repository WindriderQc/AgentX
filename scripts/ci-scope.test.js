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
    for (const job of ['core', 'benchmark', 'rag', 'data', 'compose']) {
      const output = path.join(directory, job);
      execFileSync(process.execPath, [path.join(__dirname, 'ci-scope.cjs')], {
        env: { ...process.env, CI_SCOPE_JOB: job, CI_SCOPE_BASE: '', GITHUB_OUTPUT: output }, stdio: 'ignore'
      });
      assert.equal(fs.readFileSync(output, 'utf8'), 'run=true\n', job);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
