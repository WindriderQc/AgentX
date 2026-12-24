'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodeTest = require('node:test');

// The native relay holds a Linux flock across the entire CLI invocation.
const test = process.platform === 'linux' ? nodeTest : nodeTest.skip;

const relay = path.join(__dirname, '..', 'alert-telegram-relay.js');
const token = '123:' + 'x'.repeat(25);
const ids = Array.from({ length: 5 }, (_, i) => String(i + 1).padStart(24, '0'));
const [first, second] = ids;

// Preloaded into the real CLI. Keep a synchronous record of attempts even if
// the process dies inside fetch, without recording bot URLs or message text.
function installTransport() {
  const fs = require('node:fs');
  const { active, resolved, outcomes } = JSON.parse(process.env.SCENARIO);
  const record = call => fs.appendFileSync('calls.jsonl', JSON.stringify(call) + '\n');
  const alert = id => ({
    _id: id, title: 'fixture-' + id, message: 'private fixture text', ruleId: 'example',
    status: 'active', channels: ['telegram'], createdAt: new Date().toISOString(),
  });
  const secret = fs.readFileSync('token', 'utf8');
  globalThis.fetch = async (url, { method, body }) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'core.example.test') {
      if (method === 'GET' && pathname === '/api/alerts') {
        return Response.json({ data: { alerts: active.map(alert) } });
      }
      const [, id] = pathname.match(/^\/api\/alerts\/(\d{24})(?:\/delivery-status)?$/) || [];
      if (id && method === 'GET') {
        const item = alert(id);
        if (resolved.includes(id)) item.status = 'resolved';
        return Response.json({ data: { alert: item } });
      }
      if (id && method === 'POST' && pathname.endsWith('/delivery-status')) {
        record({ id, delivery: JSON.parse(body) });
        if (outcomes[id] === 'bad-receipt') return Response.json({ status: 'error' });
        if (outcomes[id] === 'lost-receipt') throw new TypeError('lost Core reply');
        return Response.json({ status: 'success' });
      }
    }
    if (hostname === 'api.telegram.org' && method === 'POST' && pathname.endsWith('/sendMessage')) {
      const id = JSON.parse(body).text.match(/fixture-(\d{24})/)?.[1];
      record({ send: id });
      const outcome = outcomes[id];
      if (outcome === 'crash') process.kill(process.pid, 'SIGKILL');
      if (outcome === 'lost') throw new TypeError('lost reply ' + secret);
      if (outcome?.status) {
        return Response.json({ ok: false, error_code: outcome.code, description: 'error ' + secret },
          { status: outcome.status });
      }
      const result = typeof outcome === 'object' ? outcome : { message_id: 42, chat: { id: -1 }, message_thread_id: 10 };
      return Response.json({ ok: true, result });
    }
    record({ unexpected: true });
    throw new Error('unexpected request');
  };
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-quarantine-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, name);
  const write = (name, value) => fs.writeFileSync(file(name), value, { mode: 0o600 });
  const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '';
  const quarantine = () => JSON.parse(read('quarantine.json'));
  write('mock.cjs', '(' + installTransport.toString() + ')();');
  write('config.json', JSON.stringify({
    coreUrl: 'https://core.example.test', chatId: '-1', topicId: 10, tokenFile: file('token'), stateFile: file('state.json'),
  }));
  write('token', token);
  write('quarantine.json', JSON.stringify({ version: 1, entries: [] }));

  let invocation = 0;
  function run({ active = ids, resolved = [], outcomes = {}, preview = false, missingEnv = false } = {}) {
    const invocationId = (++invocation).toString(16).padStart(32, '0');
    write('calls.jsonl', '');
    const result = spawnSync(process.execPath, [
      '--require', './mock.cjs', relay, '--config', file('config.json'), '--json',
      ...(preview ? [] : ['--send']), ...(missingEnv ? ['--require-quarantine'] : []),
    ], {
      cwd, encoding: 'utf8', timeout: 10000,
      env: {
        HOME: cwd, INVOCATION_ID: invocationId,
        AGENTX_ALERT_TELEGRAM_QUARANTINE_FILE: missingEnv ? undefined : file('quarantine.json'),
        SCENARIO: JSON.stringify({ active, resolved, outcomes }),
      },
    });
    assert.ifError(result.error);
    const log = read('calls.jsonl');
    const evidence = result.stdout + result.stderr + log + read('quarantine.json') + read('state.json');
    assert.ok(!evidence.includes(token), 'bot credential leaked');
    assert.ok(!read('quarantine.json').includes('private fixture text'), 'quarantine stored message text');
    const calls = log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(!calls.some(call => call.unexpected));
    const sends = calls.filter(call => Object.hasOwn(call, 'send')).map(call => call.send);
    const deliveries = calls.filter(call => call.delivery).map(({ id, delivery }) => [id, delivery.status]);
    return { ...result, invocationId, sends, deliveries };
  }
  return { file, read, write, quarantine, run };
}

function summary(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function checkEntry(data, kind, alertId) {
  assert.equal(data.version, 1);
  assert.equal(data.entries.length, 1);
  const [entry] = data.entries;
  assert.equal(entry.kind, kind);
  assert.equal(entry.alertId, alertId);
  assert.ok(Number.isFinite(Date.parse(entry.at)));
  assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0);
}

for (const [reason, outcome] of [
  ['lost reply', 'lost'], ['HTTP 503', { status: 503, code: 503 }],
  ['missing message ID', {}], ['non-integer message ID', { message_id: 1.5, chat: { id: -1 }, message_thread_id: 10 }],
  ['wrong chat', { message_id: 42, chat: { id: -2 }, message_thread_id: 10 }],
  ['wrong topic', { message_id: 42, chat: { id: -1 }, message_thread_id: 22 }],
  ['missing chat', { message_id: 42 }],
  ['zero message ID', { message_id: 0 }],
  ['inconsistent rejection', { status: 400, code: 403 }],
]) {
  test('quarantine survives restart and four other alerts are delivered after ' + reason, t => {
    const f = fixture(t);
    const result = f.run({ outcomes: { [first]: outcome } });
    const report = summary(result);
    assert.equal(report.quarantined, 1);
    assert.equal(report.sent, 4);
    assert.deepEqual(result.sends, ids);
    assert.deepEqual(result.deliveries, ids.slice(1).map(id => [id, 'sent']));
    const data = f.quarantine();
    checkEntry(data, 'alert', first);
    assert.equal(data.invocationId, result.invocationId);
    assert.equal(fs.statSync(f.file('quarantine.json')).mode & 0o777, 0o600);

    const restart = f.run({ active: [first] });
    assert.equal(summary(restart).quarantined, 1);
    assert.deepEqual(restart.sends, []);
    assert.deepEqual(restart.deliveries, []);
    assert.deepEqual(f.quarantine().entries, data.entries);
    assert.equal(f.quarantine().invocationId, restart.invocationId);
  });
}

test('the count on a clean pass includes all unresolved entries from earlier passes', t => {
  const f = fixture(t);
  const failures = f.run({ active: [first, second], outcomes: { [first]: 'lost', [second]: {} } });
  assert.equal(summary(failures).quarantined, 2);
  assert.deepEqual(failures.deliveries, []);
  const restart = f.run({ active: [] });
  assert.equal(summary(restart).quarantined, 2);
  assert.deepEqual(restart.sends, []);
  assert.deepEqual(restart.deliveries, []);
  assert.deepEqual(f.quarantine().entries.map(item => item.alertId).sort(), [first, second]);
});

test('an abrupt stop inside sendMessage leaves a durable reservation before any reply', t => {
  const f = fixture(t);
  const crash = f.run({ outcomes: { [first]: 'crash' } });
  assert.equal(crash.signal, 'SIGKILL');
  assert.deepEqual(crash.sends, [first]);
  assert.deepEqual(crash.deliveries, []);
  const pending = f.quarantine();
  checkEntry(pending, 'alert', first);
  assert.equal(pending.entries[0].reason, 'pending');
  assert.notEqual(pending.invocationId, crash.invocationId);
  const restart = f.run();
  assert.equal(summary(restart).quarantined, 1);
  assert.deepEqual(restart.sends, ids.slice(1));
  assert.deepEqual(restart.deliveries, ids.slice(1).map(id => [id, 'sent']));
});

test('an uncertain resolution is not repeated and does not suppress another resolution', t => {
  const f = fixture(t);
  const resolved = [first, second];
  assert.equal(summary(f.run({ active: resolved })).sent, 2);
  const result = f.run({ active: [], resolved, outcomes: { [first]: 'lost' } });
  assert.equal(summary(result).resolved, 1);
  assert.deepEqual(result.sends, resolved);
  assert.deepEqual(result.deliveries, []);
  checkEntry(f.quarantine(), 'resolution', first);
  const restart = f.run({ active: [], resolved });
  assert.equal(summary(restart).quarantined, 1);
  assert.deepEqual(restart.sends, []);
  assert.deepEqual(restart.deliveries, []);
});

test('a lost Core receipt retains the Telegram acknowledgement and fails the run', t => {
  const f = fixture(t);
  const result = f.run({ outcomes: { [first]: 'lost-receipt' } });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.sends, [first]);
  assert.deepEqual(result.deliveries, [[first, 'sent']]);
  const data = f.quarantine();
  checkEntry(data, 'alert', first);
  assert.equal(data.entries[0].reason, 'acknowledged');
  assert.equal(data.entries[0].messageId, 42);
  assert.notEqual(data.invocationId, result.invocationId);
});

test('a confirmed Telegram rejection remains a failed delivery', t => {
  const f = fixture(t);
  const result = f.run({ active: [first], outcomes: { [first]: { status: 403, code: 403 } } });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.sends, [first]);
  assert.deepEqual(result.deliveries, [[first, 'failed']]);
  assert.deepEqual(f.quarantine().entries, []);
});

test('preview makes no writes or delivery attempts', t => {
  const f = fixture(t);
  const before = f.read('quarantine.json');
  const stamp = fs.statSync(f.file('quarantine.json')).mtimeMs;
  const result = f.run({ preview: true });
  assert.equal(summary(result).mode, 'preview');
  assert.deepEqual(result.sends, []);
  assert.deepEqual(result.deliveries, []);
  assert.equal(f.read('quarantine.json'), before);
  assert.equal(fs.statSync(f.file('quarantine.json')).mtimeMs, stamp);
  assert.equal(fs.existsSync(f.file('state.json')), false);
  assert.equal(fs.existsSync(f.file('quarantine.json.lock')), false);
});

test('--require-quarantine refuses to fall back to unprotected sending without a path', t => {
  const f = fixture(t);
  const result = f.run({ missingEnv: true });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.sends, []);
  assert.deepEqual(result.deliveries, []);
});

for (const [kind, raw] of [
  ['missing', null], ['truncated', '{"version":1,'], ['invalid entry', '{"version":1,"entries":[{}]}'],
]) {
  test('quarantine file (' + kind + ') stops all deliveries', t => {
    const f = fixture(t);
    if (raw === null) fs.unlinkSync(f.file('quarantine.json'));
    else f.write('quarantine.json', raw);
    const result = f.run();
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.sends, []);
    assert.deepEqual(result.deliveries, []);
    assert.equal(fs.existsSync(f.file('quarantine.json')), raw !== null);
    assert.equal(f.read('quarantine.json'), raw || '');
  });
}

test('HTTP 200 without Core success cannot clear an acknowledged intent', t => {
  const f = fixture(t);
  const result = f.run({ outcomes: { [first]: 'bad-receipt' } });
  assert.equal(result.status, 1);
  assert.equal(f.quarantine().entries[0].reason, 'acknowledged');
  const restart = f.run();
  assert.equal(summary(restart).quarantined, 1);
  assert.deepEqual(restart.sends, ids.slice(1));
});

test('bootstrap excludes the held ID before the batch limit, including in preview', t => {
  const f = fixture(t);
  const held = 'abcdef'.repeat(4);
  const active = [held, ...ids];
  fs.unlinkSync(f.file('quarantine.json'));
  const init = spawnSync(process.execPath, [path.join(__dirname, '..', 'telegram-quarantine.js'),
    'init', f.file('quarantine.json'), '--hold-alert', held], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  // Use a numeric fixture for the mocked endpoint and an alert with a distinct
  // identifier for the manual hold. No delivery, lookup or state entry for it.
  const preview = summary(f.run({ active, preview: true }));
  assert.deepEqual(preview.items.map(item => item.id), ids);
  const next = f.run({ active });
  assert.equal(summary(next).quarantined, 1);
  assert.deepEqual(next.sends, ids);
  assert.deepEqual(next.deliveries, ids.map(id => [id, 'sent']));
  checkEntry(f.quarantine(), 'alert', held);
  assert.equal(f.quarantine().entries[0].reason, 'manual');
  assert.equal(JSON.parse(f.read('state.json')).relayed[held], undefined);
});
