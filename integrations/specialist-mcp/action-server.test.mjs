import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createActionServer } from './action-server.mjs';

async function fixture(t) {
  const calls = [], audit = [];
  const server = createActionServer({
    tools: [{ name: 'change', description: 'one',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } },
        required: ['value'], additionalProperties: false },
      execute(args) {
        calls.push(args);
        if (args.value === 'fail') throw new Error('private');
        return { saved: true };
      } }],
    audit: event => audit.push(event)
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = () => {
    const socket = connect(server.address().port, '127.0.0.1');
    t.after(() => socket.destroy());
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    return { send: data => socket.write(JSON.stringify(data) + '\n'),
      read: async () => JSON.parse((await lines.next()).value ?? 'null'), socket };
  };
  return { client, audit, calls };
}

const req = { name: 'change', args: { value: 'ok' } };

test('role-local discovery, malformed commands and model approval fields never execute', async t => {
  const { client, calls } = await fixture(t);
  const c = client();
  c.send('list');
  assert.deepEqual((await c.read()).schemas.map(s => s.name), ['change']);
  for (const data of ['accept', { name: 'other', args: req.args }, { ...req, args: { ...req.args, approved: true } }]) {
    const conn = client();
    conn.send(data);
    assert.ok((await conn.read()).error);
  }
  assert.deepEqual(calls, []);
});

test('only a second, one-time answer on the reviewing connection applies the frozen request', async t => {
  const { client, calls, audit } = await fixture(t);
  for (const choice of ['deny', { ...req, args: { value: 'different' } }, null]) {
    const c = client();
    c.send(req);
    assert.deepEqual(await c.read(), { review: req });
    if (choice) c.send(choice);
    else c.socket.end();
    assert.equal(await c.read(), null);
  }
  const c = client();
  c.send(req);
  assert.deepEqual(await c.read(), { review: req });
  assert.deepEqual(calls, []);
  c.send('accept');
  assert.deepEqual(await c.read(), { result: { saved: true } });
  assert.equal(await c.read(), null);
  assert.deepEqual(calls, [req.args]);
  assert.deepEqual(audit, [{ name: 'change', success: true }]);
});

test('action failures are redacted and never retried', async t => {
  const { client, calls, audit } = await fixture(t);
  const c = client();
  c.send({ name: 'change', args: { value: 'fail' } });
  await c.read();
  c.send('accept');
  assert.match((await c.read()).error, /^Outcome unverified/);
  assert.equal(calls.length, 1);
  assert.deepEqual(audit, [{ name: 'change', success: false }]);
});
