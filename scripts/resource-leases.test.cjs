'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const cli = path.join(__dirname, 'maintenance-actions.cjs');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const claim = (actor, resources) => ['--actor', actor, '--claim', 'Work by ' + actor, '--resources', resources];
const release = (actor, id) => ['--actor', actor, '--release', 'Finished', '--lease-id', id];

// Each call starts a new process. The only coordination shared by claimants
// is their temporary instance on disk.
function instance(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentx-resource-leases-'));
  const receipts = path.join(root, 'receipts');
  const env = { AGENTX_ENV_FILE: path.join(root, 'instance.env'), AGENTX_PROJECT_NAME: 'synthetic-lease',
    AGENTX_LEAD_FILE: path.join(root, 'LEAD.md'), AGENTX_ACTION_RECEIPTS_DIR: receipts };
  fs.writeFileSync(env.AGENTX_LEAD_FILE, '---\nheld_by: none\nsince: \nnotes: Initial history\n---\n\n# Fixture\n');
  const children = new Map();
  t.after(async () => {
    for (const child of children.keys()) child.kill('SIGKILL');
    await Promise.allSettled(children.values());
    fs.rmSync(root, { recursive: true, force: true });
  });

  function start(args) {
    const child = spawn(process.execPath, [cli, 'lease', ...args], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    const notices = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        children.delete(child);
        resolve({ code, signal, stdout });
      });
    });
    children.set(child, done);
    async function waiting() {
      const line = await notices.next();
      assert.equal(line.done, false, 'waiter exited before reporting contention');
      const notice = JSON.parse(line.value);
      assert.equal(notice.state, 'waiting');
      return notice;
    }
    return { child, waiting, done };
  }

  async function wait(actor, resources) {
    const attempt = start([...claim(actor, resources), '--queue-minutes', '1']);
    return { ...attempt, notice: await attempt.waiting() };
  }

  function result({ code, signal, stdout }, expected = 0) {
    assert.equal(signal, null);
    assert.equal(code, expected, stdout);
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.outcome, expected === 0 ? 'completed' : 'refused');
    return receipt.result;
  }
  const run = async (args, code) => result(await start(args).done, code);
  const probe = resources => run(['--dry-run', '--resources', resources]);
  const files = () => fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.statSync(file);
    return [name, stat.mtimeMs, stat.isFile() && fs.readFileSync(file, 'utf8')];
  });
  return { start, wait, run, result, probe, files, count: () => fs.readdirSync(receipts).length };
}

test('concurrent disjoint claims and releases preserve all sibling owners', async t => {
  const f = instance(t);
  const resources = ['hermes:alpha', 'hermes:beta', 'telegram', 'networkx', 'checkout:product', 'service:core'];
  const claims = await Promise.all(resources.map((scope, i) => f.run(claim('owner-' + i, scope))));
  assert.equal(new Set(claims.map(row => row.leaseId)).size, resources.length);
  for (const [i, row] of claims.entries()) {
    assert.match(row.leaseId, uuid);
    assert.deepEqual(row.resources, [resources[i]]);
  }
  const state = await f.probe(resources.join(','));
  assert.equal(state.available, false);
  assert.deepEqual(state.unblocked, []);
  assert.deepEqual(state.blockers.map(row => row.actor).sort(), resources.map((_, i) => 'owner-' + i));
  await Promise.all(claims.map((row, i) => f.run(release('owner-' + i, row.leaseId))));
  assert.equal((await f.probe(resources.join(','))).available, true);
});

test('a concurrent same-resource race has one winner and all losers are refused', async t => {
  const f = instance(t);
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => f.start(claim('actor-' + i, 'telegram')).done));
  const winner = attempts.findIndex(attempt => attempt.code === 0);
  assert.notEqual(winner, -1);
  const results = attempts.map((attempt, i) => f.result(attempt, i === winner ? 0 : 4));
  const actor = 'actor-' + winner;
  assert.deepEqual((await f.probe('telegram')).blockers.map(row => row.actor), [actor]);
  await f.run(release(actor, results[winner].leaseId));
});

test('overlapping simultaneous bundles have one winner and no partial grant', async t => {
  const f = instance(t);
  const extras = ['hermes:alpha', 'hermes:beta'];
  const bundles = [extras[0] + ',telegram', 'telegram,' + extras[1]];
  const attempts = await Promise.all(bundles.map((set, i) => f.start(claim('operator-' + i, set)).done));
  const winner = attempts.findIndex(attempt => attempt.code === 0);
  assert.notEqual(winner, -1);
  const granted = f.result(attempts[winner]);
  f.result(attempts[1 - winner], 4);
  const report = await f.probe('hermes:alpha,telegram,hermes:beta');
  assert.deepEqual(report.unblocked, [extras[1 - winner]]);
  assert.deepEqual(report.blockers.map(row => row.actor), ['operator-' + winner]);
  await f.run(release('operator-' + winner, granted.leaseId));
});

test('a refused compound claim never takes a free resource and inspection leaves no trace', async t => {
  const f = instance(t);
  const owner = await f.run([...claim('owner', 'hermes:alpha'), '--estimate-minutes', '5']);
  await f.run(claim('other', 'telegram,hermes:alpha'), 4);
  const before = f.files();
  const report = await f.probe('telegram,hermes:alpha');
  assert.deepEqual(f.files(), before);
  assert.equal(report.available, false);
  assert.deepEqual(report.unblocked, ['telegram']);
  assert.equal(report.blockers.length, 1);
  const [blocker] = report.blockers;
  assert.equal(blocker.actor, 'owner');
  assert.equal(blocker.purpose, 'Work by owner');
  assert.deepEqual(blocker.resources, ['hermes:alpha']);
  assert.deepEqual(blocker.conflicts, ['hermes:alpha']);
  assert.ok(Number.isFinite(Date.parse(blocker.estimatedEnd)));
  const free = await f.run(claim('other', 'telegram'));
  await f.run(release('owner', owner.leaseId));
  assert.equal((await f.probe('telegram')).available, false);
  await f.run(release('other', free.leaseId));
});

test('global leases and parent scopes are exclusive in both acquisition orders', async t => {
  const f = instance(t);
  const global = ['--actor', 'legacy', '--claim', 'Whole instance'];
  await f.run(global);
  await f.run(claim('child', 'hermes:alpha'), 4);
  assert.equal((await f.probe('networkx')).available, false);
  await f.run(['--actor', 'legacy', '--release', 'Done']);
  const child = await f.run(claim('child', 'hermes:alpha'));
  await f.run(global, 4);
  await f.run(claim('parent', 'hermes'), 4);
  await f.run(release('child', child.leaseId));
  const parent = await f.run(claim('parent', 'hermes'));
  await f.run(claim('child', 'hermes:beta'), 4);
  const separate = await f.run(claim('other', 'networkx'));
  await f.run(release('parent', parent.leaseId));
  await f.run(release('other', separate.leaseId));
});

test('the same actor cannot release a replacement lease using its previous ID', async t => {
  const f = instance(t);
  const request = claim('owner', 'service:core');
  const first = await f.run(request);
  await f.run(release('owner', first.leaseId));
  const second = await f.run(request);
  assert.notEqual(first.leaseId, second.leaseId);
  await f.run(release('owner', first.leaseId), 4);
  await f.run(release('other', second.leaseId), 4);
  await f.run(['--actor', 'owner', '--release', 'Missing ID'], 4);
  assert.equal((await f.probe('service:core')).available, false);
  await f.run(release('owner', second.leaseId));
});

test('a queued claim waits without writing refusal receipts, then acquires the whole set', async t => {
  const f = instance(t);
  const held = await f.run(claim('first', 'telegram'));
  const waiter = await f.wait('second', 'telegram,networkx');
  assert.deepEqual(waiter.notice.unblocked, ['networkx']);
  assert.deepEqual(waiter.notice.blockers.map(row => row.actor), ['first']);
  assert.equal(waiter.child.exitCode, null);
  assert.equal(f.count(), 1);
  // A competing grant during the wait must be rechecked at every wakeup.
  const other = await f.run(claim('third', 'networkx'));
  assert.deepEqual((await waiter.waiting()).blockers.map(row => row.actor).sort(), ['first', 'third']);
  await f.run(release('first', held.leaseId));
  const changed = await waiter.waiting();
  assert.deepEqual(changed.blockers.map(row => row.actor), ['third']);
  assert.deepEqual(changed.unblocked, ['telegram']);
  assert.equal(f.count(), 3);
  await f.run(release('third', other.leaseId));
  const granted = f.result(await waiter.done);
  assert.deepEqual([...granted.resources].sort(), ['networkx', 'telegram']);
  assert.equal(f.count(), 5);
  const state = await f.probe('networkx,telegram');
  assert.deepEqual(state.unblocked, []);
  assert.deepEqual(state.blockers.map(row => row.actor), ['second']);
  await f.run(release('second', granted.leaseId));
});

test('interrupting a blocked claimant grants nothing and leaves the holder intact', async t => {
  const f = instance(t);
  const held = await f.run(claim('first', 'telegram'));
  const waiter = await f.wait('second', 'telegram,networkx');
  assert.equal(waiter.child.kill('SIGKILL'), true);
  const interrupted = await waiter.done;
  assert.equal(interrupted.signal, 'SIGKILL');
  const report = await f.probe('telegram,networkx');
  assert.deepEqual(report.unblocked, ['networkx']);
  assert.deepEqual(report.blockers.map(row => row.actor), ['first']);
  await f.run(release('first', held.leaseId));
  assert.equal((await f.probe('telegram,networkx')).available, true);
});
