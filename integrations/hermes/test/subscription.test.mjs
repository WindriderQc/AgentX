import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { mkdtemp, writeFile, chmod, mkdir, symlink, rm, readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { describe, invoke, headers, allowed, readPrivate } = require('../subscription/client.cjs');
const { maintain } = require('../subscription/maintain.cjs');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'owner.json');
  const spec = { schema: 'agentx.hermes-subscription/v1', agentId: 'example', home: dir,
    accountSha256: createHash('sha256').update('account').digest('hex'), core: 'http://127.0.0.1:3180',
    runtimeRoot: dir, revision: 'a'.repeat(40),
    models: [{ id: 'example', name: 'Example', contextWindow: 8192, maxTokens: 4096 }] };
  await mkdir(join(dir, 'workspace/hermes_cli'), { recursive: true });
  await mkdir(join(dir, 'venv/bin'), { recursive: true });
  for (const name of ['auth', 'auth_codex']) await writeFile(join(dir, 'workspace/hermes_cli', name + '.py'), '');
  await writeFile(join(dir, 'revision'), spec.revision);
  const save = config => writeFile(path, JSON.stringify(config), { mode: 0o600 });
  await save(spec);
  const python = join(dir, 'venv/bin/python');
  const stub = script => writeFile(python, '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  await stub('exit 1');
  return { dir, path, spec, save, stub };
}

test('offline discovery requires private, exact, versioned metadata and executable runtime', async t => {
  const { dir, path, spec, save } = await fixture(t);
  const owner = await describe(path);
  assert.equal(owner.runtimeVersion, spec.revision);
  assert.deepEqual(owner.models, spec.models);
  for (const patch of [{ token: 'secret' }, { revision: 'b'.repeat(40) }, { home: 'relative' },
    { models: spec.models.concat(spec.models) }, { core: 'http://example.org' }, { core: 'http://localhost/a' },
    { models: [{ ...spec.models[0], maxTokens: 999999 }] }]) {
    await save({ ...spec, ...patch });
    await assert.rejects(describe(path));
  }
  await symlink(path, join(dir, 'link'));
  await assert.rejects(readPrivate(join(dir, 'link')));
  await chmod(path, 0o644);
  await assert.rejects(readPrivate(path));
});

test('bearer stays on private pipe, account and expected descriptor must both match', async t => {
  const { path, stub, spec, save, dir } = await fixture(t);
  const owner = await describe(path);
  process.env.AGENTX_TEST_SECRET = 'not inherited';
  t.after(() => { delete process.env.AGENTX_TEST_SECRET; });
  await stub(`test -z "\${AGENTX_TEST_SECRET-}"
test "$1" = "-IB"
echo '{"accessToken":"opaque","accountId":"account"}'`);
  assert.deepEqual(await headers(path, owner), { authorization: 'Bearer opaque', 'chatgpt-account-id': 'account' });
  await stub(`echo '{"accessToken":"opaque","accountId":"wrong"}'`);
  await assert.rejects(headers(path, owner));
  await stub('touch invoked');
  await save({ ...spec, agentId: 'different' });
  await assert.rejects(headers(path, owner));
  await assert.rejects(readFile(join(dir, 'invoked')), { code: 'ENOENT' });
});

test('maintenance emits metadata only and never forwards process errors', async t => {
  const { path, stub } = await fixture(t);
  const owner = await describe(path);
  await stub(`test "$7" = "--refresh-if-needed"
echo '{"ready":true,"expiresAt":123,"refreshed":false,"refreshDue":false,"accessToken":"opaque"}'`);
  assert.deepEqual(await maintain([path]), { ready: true, expiresAt: 123, refreshed: false, refreshDue: false });
  await assert.rejects(maintain([path, '--arbitrary']));
  await stub('echo opaque; echo private >&2; exit 1');
  await assert.rejects(invoke(owner), { message: 'HERMES_OAUTH_UNAVAILABLE' });
  await stub('echo opaque; echo REFRESH_UNCONFIRMED >&2; exit 1');
  await assert.rejects(invoke(owner), { message: 'REFRESH_UNCONFIRMED' });
});

test('only explicit Core decisions on cloud spend admit a call', async () => {
  const escalation = { gate_basis: 'cloud_spend', cloud_allowed: true, recommendation: 'limited' };
  for (const [body, expected] of [[{ escalation }, true], [{ escalation, success: false }, false],
    [{ data: { escalation } }, false], [{ escalation: { ...escalation, recommendation: 'deny' } }, false],
    [{ escalation: { ...escalation, gate_basis: 'other' } }, false], [null, false]]) {
    assert.equal(await allowed('http://localhost', async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(url.pathname, '/api/budget/escalation-recommendation');
      return Response.json(body);
    }), expected);
  }
});
