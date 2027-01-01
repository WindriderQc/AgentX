import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createActionServer } from './action-server.mjs';

async function fixture(t, tools) {
  const calls = [], audit = [];
  const server = createActionServer({
    tools: tools ?? [{ name: 'change', description: 'one',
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
  return { client, audit, calls, server };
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

import { createMailActions } from './mail-actions.mjs';
import { createFinanceActions } from './finance-actions.mjs';

const examples = {
  gmail_create_draft: { to: 'a@example.org', subject: 'result', body: 'hi' },
  gmail_label_thread: { threadId: '1870abcdef123456', label: 'check' },
  finance_categorize: { scope: 'transaction', id: 'a'.repeat(24), category: 'Épicerie', tags: ['test-1'] },
  finance_apply_plan: { op: 'add', section: 'watch', label: 'fixture', dueDate: '2028-02-29' }
};
for (const tools of [createMailActions({ config: { account: 'fixture@example.org' } }),
  createFinanceActions({ baseUrl: 'http://fixture.invalid' })]) {
  for (const { name } of tools) {
    test(name + ' review expires, resists substitution, applies once and stops on ambiguity', async t => {
      const req = { name, args: examples[name] };
      const effects = [];
      const { client, audit, server } = await fixture(t, tools.map(tool => ({ ...tool, execute(args) {
        effects.push({ name: tool.name, args });
        if (effects.length > 1) throw new Error('result lost');
        return { saved: true };
      } })));
      async function review() {
        const c = client();
        c.send(req);
        assert.deepEqual(await c.read(), { review: req });
        return c;
      }
      const other = client();
      other.send('accept');
      assert.ok((await other.read()).error);
      const altered = await review();
      altered.send({ ...req, args: {} });
      assert.equal(await altered.read(), null);
      server.once('connection', s => s.setTimeout(100));
      const expired = await review();
      assert.equal(await expired.read(), null);
      assert.deepEqual(effects, []);
      const approved = await review();
      approved.send('accept');
      assert.deepEqual(await approved.read(), { result: { saved: true } });
      assert.equal(await approved.read(), null);
      const retry = client();
      retry.send('accept');
      assert.ok((await retry.read()).error);
      assert.deepEqual(effects, [req]);
      const ambiguous = await review();
      ambiguous.send('accept');
      assert.match((await ambiguous.read()).error, /unverified/);
      assert.equal(await ambiguous.read(), null);
      assert.deepEqual(effects, [req, req]);
      assert.deepEqual(audit, [{ name, success: true }, { name, success: false }]);
    });
  }
}
