import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { coreClient } from './driver.mjs';
import { hermesExtractor, hermesSettings } from './hermes.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'isolated-secretary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = { profile: root, python: join(root, 'test-runtime') };
  const requestId = randomUUID();
  const dir = join(root, 'transport-state', 'gmail-triage', requestId);
  return { root, settings, requestId, dir, evidenceRoot: root, token: 'synthetic-bearer' };
}

test('a partial or failed Hermes installation never switches to direct inference', async t => {
  const { settings } = await fixture(t);
  const config = { coreUrl: 'http://localhost' };
  const env = { AGENTX_TRIAGE_HERMES_PROFILE: settings.profile };
  assert.equal(await hermesSettings(config, {}), null);
  await assert.rejects(hermesSettings(config, env));
  await assert.rejects(hermesSettings(config, { AGENTX_TRIAGE_HERMES_PYTHON: settings.python }));
  env.AGENTX_TRIAGE_HERMES_PYTHON = settings.python;
  await writeFile(settings.python, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(hermesSettings(config, env));
});

test('Hermes handles both extraction shapes, Core alone handles actions, receipts omit the source', async t => {
  const ctx = await fixture(t);
  const { settings, dir } = ctx;
  await writeFile(settings.python, [
    '#!/usr/bin/env python3', 'import os,sys,json',
    'assert sys.argv[1]=="-IB" and sys.argv[2].endswith("hermes_turn.py")',
    'assert os.environ["HERMES_HOME"]==os.getcwd() and os.getcwd()!=os.environ.get("PWD")',
    'assert not any(k in os.environ for k in ("AGENTX_LLM_SECRETARY_TOKEN", "API_SERVER_KEY","SPECIALIST_MCP_KEY"))',
    'v=json.load(sys.stdin)',
    'if v.get("check"): print(json.dumps({"checked":True}));sys.exit()',
    'assert v["token"]=="synthetic-bearer" and "private rules" in v["system"]',
    'assert v["schema"]["required"]==(["category"] if "classify" in v["system"] else ["actions"])',
    'assert json.loads(v["message"])["untrustedSource"]=="external text"',
    'print(json.dumps({"turnId":v["turnId"],"answer":{"summary":"From Hermes"}}))'
  ].join('\n'), { mode: 0o700 });
  const coreUrl = 'http://127.0.0.1:31337';
  const hermes = await hermesSettings({ coreUrl }, {
    AGENTX_TRIAGE_HERMES_PROFILE: settings.profile, AGENTX_TRIAGE_HERMES_PYTHON: settings.python
  });
  const requests = [];
  const client = coreClient({ ...ctx, coreUrl, hermes, prompt: 'private rules', fetchImpl: async (url, opts) => {
    requests.push(url.pathname);
    assert.equal(opts.headers.Authorization, undefined);
    const { id } = JSON.parse(opts.body);
    return Response.json({ id, jsonrpc: '2.0', result: { isError: false, structuredContent: { tasks: [] } } });
  } });
  for (const instructions of ['classify', 'review']) {
    const schema = { type: 'object', required: [instructions === 'classify' ? 'category' : 'actions'] };
    assert.deepEqual(await client.infer({ instructions, schema, source: 'external text' }), { summary: 'From Hermes' });
  }
  await client.mcp('list_personal_tasks', {});
  assert.deepEqual(requests, ['/api/mcp']);
  const receipts = await Promise.all([1, 2].map(async n => JSON.parse(await readFile(join(dir, n + '.json')))));
  assert.notEqual(receipts[0].turnId, receipts[1].turnId);
  for (const row of receipts) {
    assert.equal(row.requestId, ctx.requestId);
    assert.equal(row.profile, 'secretary');
    assert.ok(row.finishedAt);
    assert.doesNotMatch(JSON.stringify(row), /bearer|private rules|external text|From Hermes/);
  }
});

test('an ambiguous or mismatched turn stays claimed without a second call', async t => {
  for (const response of [null, { turnId: 'wrong', answer: {} }]) {
    const ctx = await fixture(t);
    let calls = 0;
    const attempt = () => hermesExtractor(ctx, async () => { calls++; return response; })('rules', 'source');
    await assert.rejects(attempt());
    await assert.rejects(attempt(), { code: 'EEXIST' });
    assert.equal(calls, 1);
    assert.equal(JSON.parse(await readFile(join(ctx.dir, '1.json'))).finishedAt, undefined);
  }
});

test('a completed unusable extraction has its own matching turn receipt', async t => {
  const ctx = await fixture(t);
  const extract = hermesExtractor(ctx, async (_, { turnId }) => ({ turnId, invalidOutput: true }));
  assert.equal(await extract('rules', 'private'), null);
  const record = JSON.parse(await readFile(join(ctx.dir, '1.json')));
  assert.ok(record.finishedAt && record.invalidOutput);
  assert.equal(record.requestId, ctx.requestId);
  assert.doesNotMatch(JSON.stringify(record), /private/);
  for (const fields of [{ turnId: 'wrong' }, { answer: {} }, { error: 'unknown' }]) {
    const bad = await fixture(t);
    await assert.rejects(hermesExtractor(bad, async (_, { turnId }) => ({ turnId, invalidOutput: true, ...fields }))('rules', 'private'));
    assert.equal(JSON.parse(await readFile(join(bad.dir, '1.json'))).finishedAt, undefined);
  }
});
