'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const sweep = 'alert-governance-sweep';
const alerts = 'alert-telegram-relay';
const rule = { ruleId: 'example', name: 'Example', severity: 'warning', renotifyMs: 0 };
const rules = { data: { rules: [rule] } };

// Exercise the actual CLI exit status. No request leaves the subprocess.
function run(t, script, replies, expectedCalls, exitCode, { receipt = false, extraArgs = [] } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'core-read-refusal-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const coreUrl = 'https://core.example.test';
  const config = script === sweep
    ? { schemaVersion: 1, authority: 'agentx-operator', managedRules: [rule], detectors: { inferenceActivity: { windowHours: 1 } } }
    : { coreUrl, chatId: '-1', tokenFile: 'token', stateFile: 'state.json' };
  fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(cwd, 'token'), '123:' + 'x'.repeat(25));
  fs.writeFileSync(path.join(cwd, 'mock.cjs'), `
    const replies = ${JSON.stringify(replies)};
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const { hostname, pathname } = new URL(url);
      const target = hostname === 'api.telegram.org' ? pathname.split('/').pop() : pathname;
      console.log('call ' + method + ' ' + target);
      if (!replies.length) throw new TypeError('fetch failed');
      return Response.json(replies.shift());
    };
  `);
  const args = script === sweep ? ['--apply', '--core-url', coreUrl] : ['--send'];
  const result = spawnSync(process.execPath, [
    '--require', './mock.cjs', path.join(__dirname, '..', script + '.js'), '--config', 'config.json', ...args, ...extraArgs,
  ], { cwd, encoding: 'utf8', timeout: 10000, env: { ...process.env, AGENTX_ALERT_GOVERNANCE_RECEIPT: 'receipt.json' } });
  assert.ifError(result.error);
  const calls = result.stdout.split(/\r?\n/).filter(line => line.startsWith('call ')).map(line => line.slice(5));
  assert.deepEqual(calls, expectedCalls, result.stderr);
  assert.equal(fs.existsSync(path.join(cwd, 'receipt.json')), receipt);
  assert.equal(fs.existsSync(path.join(cwd, 'state.json')), expectedCalls.includes('POST sendMessage'));
  assert.equal(result.status, exitCode, result.stderr);
}

const getRules = 'GET /api/alerts/rules';
for (const [script, firstRead] of [
  [alerts, 'GET /api/alerts'],
  ['council-telegram-relay', 'GET /api/roundtable/mirror/recent'],
  [sweep, getRules],
]) {
  test(`${script} refuses before any effect when Core is unreachable`, t => {
    run(t, script, [], [firstRead], 2);
  });
}

test('a failed delivery receipt after a Telegram send remains uncertain', t => {
  const alert = { _id: 'a1', status: 'active', channels: ['telegram'], createdAt: new Date().toISOString() };
  run(t, alerts, [{ data: { alerts: [alert] } }, { ok: true, result: {} }],
    ['GET /api/alerts', 'POST sendMessage', 'POST /api/alerts/a1/delivery-status'], 1);
});

test('a second Core read can still refuse when no rule needed a write', t => {
  run(t, sweep, [rules], [getRules, getRules], 2);
});

test('a lost rule creation response or failed read after creation stays uncertain', t => {
  const empty = { data: { rules: [] } };
  const create = [getRules, 'POST /api/alerts/rules'];
  run(t, sweep, [empty], create, 1);
  run(t, sweep, [empty, {}], [...create, getRules], 1);
});

test('an unavailable next page prevents delivery of alerts on the first page', t => {
  const page = Array.from({ length: 100 }, (_, n) => ({
    _id: String(n), status: 'active', channels: ['telegram'], createdAt: new Date().toISOString(),
  }));
  run(t, alerts, [{ data: { alerts: page, total: 101 } }], ['GET /api/alerts', 'GET /api/alerts'], 2);
});

test('a later Core read can refuse only until the sweep attempts an evaluation', t => {
  const extraArgs = ['--report-inference-activity'];
  const ecosystem = 'GET /api/nerve-center/ecosystem';
  run(t, sweep, [rules, rules], [getRules, getRules, ecosystem], 2, { extraArgs });
  const drift = { data: { rules: [rule, { ...rule, ruleId: 'unexpected' }] } };
  const evaluate = [getRules, getRules, 'POST /api/alerts/evaluate'];
  run(t, sweep, [drift, drift, {}], [...evaluate, ecosystem], 1, { extraArgs });
  // The evaluation succeeded and the sweep wrote a receipt for the remaining drift.
  run(t, sweep, [drift, drift, {}], evaluate, 1, { receipt: true });
});
