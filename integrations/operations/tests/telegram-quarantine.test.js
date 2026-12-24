'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodeTest = require('node:test');
const { initialize, withQuarantine } = require('../telegram-quarantine');
const { run, validateConfig } = require('../alert-telegram-relay');

const test = process.platform === 'linux' ? nodeTest : nodeTest.skip;
const id = '0123456789abcdef01234567';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'held-telegram-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'held.json');
}

test('initialization rejects partial identities and never overwrites a hold', async t => {
  const file = fixture(t);
  assert.throws(() => initialize(file, id.slice(-6)));
  assert.equal(fs.existsSync(file), false);
  initialize(file, id);
  assert.throws(() => initialize(file), { code: 'EEXIST' });
  await withQuarantine(file, false, ledger => {
    assert.equal(ledger.held('alert', id), true);
    assert.equal(ledger.held('resolution', id), false);
    assert.throws(() => ledger.reserve('alert', id));
  });
});

test('only one sender can select alerts, even across atomic ledger replacements', async t => {
  const file = fixture(t);
  initialize(file);
  await withQuarantine(file, true, async ledger => {
    ledger.reserve('alert', id);
    await assert.rejects(withQuarantine(file, true, () => assert.fail('concurrent sender')), /lock/);
  });
  await withQuarantine(file, true, ledger => {
    assert.equal(ledger.held('alert', id), true);
    assert.equal(ledger.size, 1);
  });
});

test('a failed reservation cannot reach Telegram, a failed state write retains the acknowledgement', async t => {
  const file = fixture(t);
  initialize(file);
  const config = validateConfig({ quarantineFile: file, tokenFile: 'fixture', chatId: '-123', stateFile: file + '.state' });
  let sends = 0;
  const deps = {
    token: 'fixture', config,
    fetch: async url => {
      if (url.includes('/api/alerts?')) {
        return Response.json({ data: { alerts: [{ _id: id, channels: ['telegram'], status: 'active',
          ruleId: 'example', createdAt: new Date().toISOString() }] } });
      }
      assert.ok(url.endsWith('/sendMessage'));
      sends++;
      return Response.json({ ok: true, result: { message_id: 8, chat: { id: -123 } } });
    },
    writeState() { throw new Error('state unavailable'); },
  };
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('no space'); });
  await assert.rejects(run({ send: true }, deps), /no space/);
  assert.equal(sends, 0);
  rename.mock.restore();
  await assert.rejects(run({ send: true }, deps), /state unavailable/);
  assert.equal(sends, 1);
  const restart = await run({ send: true }, deps);
  assert.equal(restart.quarantined, 1);
  assert.equal(sends, 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries[0].reason, 'acknowledged');
});

test('unsafe or duplicate records never become a clean start', async t => {
  const file = fixture(t);
  initialize(file, id);
  const value = JSON.parse(fs.readFileSync(file));
  fs.chmodSync(file, 0o644);
  await assert.rejects(withQuarantine(file, true, assert.fail), /private/);
  fs.chmodSync(file, 0o600);
  const link = file + '.link';
  fs.symlinkSync(file, link);
  await assert.rejects(withQuarantine(link, true, assert.fail), /private/);
  value.entries.push(value.entries[0]);
  fs.writeFileSync(file, JSON.stringify(value));
  await assert.rejects(withQuarantine(file, true, assert.fail), /entry/);
});

test('the relay leaves unattempted messages eligible when timeouts consume the run budget', async t => {
  const file = fixture(t);
  initialize(file);
  const config = validateConfig({ quarantineFile: file, tokenFile: 'fixture', chatId: '-123', stateFile: file + '.state' });
  const active = ['one', 'two', 'three', 'four'].map(_id => ({
    _id, title: _id, channels: ['telegram'], status: 'active', ruleId: 'example', createdAt: new Date().toISOString(),
  }));
  let elapsed = 0;
  const attempts = [];
  const deps = {
    config, token: 'fixture', monotonic: () => elapsed,
    fetch: async (url, init) => {
      if (url.includes('/api/alerts?')) return Response.json({ data: { alerts: active } });
      assert.ok(url.endsWith('/sendMessage'));
      attempts.push(JSON.parse(init.body).text.split('\n')[0]);
      elapsed += 15000;
      throw new Error('timeout');
    },
  };
  const first = await run({ send: true }, deps);
  assert.equal(first.quarantined, 2);
  assert.equal(first.budgetExhausted, true);
  assert.equal((await run({ send: true }, deps)).quarantined, 4);
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts).size, 4);
});

test('a new Core reminder can pass while the original occurrence remains quarantined', async t => {
  const file = fixture(t);
  initialize(file);
  const config = validateConfig({ quarantineFile: file, tokenFile: 'fixture', chatId: '-123', stateFile: file + '.state' });
  const alert = { _id: id, ruleId: 'example', status: 'active', channels: ['telegram'],
    notificationCount: 1, createdAt: new Date().toISOString() };
  let sends = 0;
  let receipts = 0;
  const deps = {
    config, token: 'fixture',
    fetch: async url => {
      if (url.includes('/api/alerts?')) return Response.json({ data: { alerts: [alert] } });
      if (url.endsWith('/delivery-status')) {
        receipts++;
        return Response.json({ status: 'success' });
      }
      assert.ok(url.endsWith('/sendMessage'));
      sends++;
      if (sends === 1) throw new Error('timeout');
      return Response.json({ ok: true, result: { message_id: 101, chat: { id: -123 } } });
    },
  };
  const deliver = () => run({ send: true }, deps);
  assert.equal((await deliver()).quarantined, 1);
  alert.occurrenceCount = 3;
  assert.equal((await deliver()).sent, 0);
  assert.equal(sends, 1);
  assert.equal(receipts, 0);
  alert.notificationCount = 2;
  assert.equal((await deliver()).sent, 1);
  assert.equal((await deliver()).sent, 0);
  assert.equal(receipts, 2);
  assert.equal(sends, 2);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries[0].notificationCount, 1);
});
