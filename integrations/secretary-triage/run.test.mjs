import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { configure, dispatch } from './run.mjs';
import { prepareReview } from './driver.mjs';

const cli = fileURLToPath(new URL('run.mjs', import.meta.url));
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'synthetic-mail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const config = { coreUrl: 'http://127.0.0.1:31337', account: 'synthetic@example.org', agentIds: ['secretary'],
    evidenceRoot: dir, evidenceHelperPath: file('helper.py'), keyringPasswordFile: file('key'),
    gogPath: file('gog'), auditLog: file('audit.jsonl'), triageStateFile: file('state.json') };
  const argv = [file('config.json'), file('prompt')];
  const requestId = randomUUID();
  const env = { AGENTX_OPERATION_REQUEST_ID: requestId, AGENTX_LLM_SECRETARY_TOKEN: 'fixture-token' };
  for (const name of ['prompt', 'key', 'helper.py', 'gog']) await writeFile(file(name), 'test', { mode: 0o600 });
  await chmod(config.gogPath, 0o700);
  await writeFile(argv[0], JSON.stringify(config), { mode: 0o600 });
  return { config, env, argv, dir, file, requestId };
}

test('invalid private launch settings fail before any work', async t => {
  const { config, env, argv } = await fixture(t);
  await configure(argv, env);
  await assert.rejects(configure(argv, { ...env, AGENTX_OPERATION_REQUEST_ID: '../out' }));
  await assert.rejects(configure(argv, { ...env, AGENTX_LLM_SECRETARY_TOKEN: '' }));
  await chmod(argv[1], 0o644);
  await assert.rejects(configure(argv, env));
  await chmod(argv[1], 0o600);
  for (const patch of [{ agentIds: ['other'] }, { account: 'auto' }, { coreUrl: 'http://example.org/' },
    { coreUrl: 'http://localhost@housing.example' }, { auditLog: 'local' }]) {
    await writeFile(argv[0], JSON.stringify({ ...config, ...patch }));
    await assert.rejects(configure(argv, env));
  }
  const result = spawnSync(process.execPath, [cli, ...argv], { env, encoding: 'utf8' });
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', '']);
});

test('unknown operations remain fenced; verified private receipts replay without any dispatch', async t => {
  const { config, requestId } = await fixture(t);
  let count = 0;
  const run = () => { count++; return {}; };
  await assert.rejects(dispatch({ config, requestId }, () => { throw new Error('interrupted'); }));
  await assert.rejects(dispatch({ config, requestId }, run));
  const next = { config, requestId: randomUUID() };
  const receipt = { kind: 'gmail-triage', requestId: next.requestId, verified: true };
  assert.deepEqual(await dispatch(next, run), receipt);
  assert.deepEqual(await dispatch(next, run), receipt);
  assert.equal(count, 1);
});

test('real CLI with synthetic gog, Core and helper verifies Unicode pages and existing labels, no OpenClaw', async t => {
  const { config, env, argv, file, requestId } = await fixture(t);
  await writeFile(config.gogPath, [
    '#!/usr/bin/env python3', 'import json, sys, os', 'from pathlib import Path',
    'assert "AGENTX_LLM_SECRETARY_TOKEN" not in os.environ',
    'args=sys.argv', 'assert "--gmail-no-send" in args',
    'if "--enable-commands-exact=gmail.messages.search" in args:',
    '    result=[{"id":"abcdef123456","threadId":"abcdef123450"}] if any(a.startswith("in:inbox") for a in args) else []',
    'elif "--enable-commands-exact=gmail.labels.list" in args:',
    '    result=[{"name":"Secretary/Review","id":"review"},{"name":"Secretary/Processed","id":"processed"}]',
    'elif "--enable-commands-exact=gmail.messages.modify" in args:',
    '    assert args[-2:]==["abcdef123456","--add=Secretary/Review,Secretary/Processed"]',
    '    Path(__file__).with_name("changed").touch(exist_ok=False)', '    result={}',
    'else: raise AssertionError', 'print(json.dumps(result))', ''
  ].join('\n'));
  await writeFile(config.evidenceHelperPath, [
    'import sys, json, os', 'from pathlib import Path',
    'assert "AGENTX_LLM_SECRETARY_TOKEN" not in os.environ',
    'if "native_next" in sys.argv: result={"outcome":"empty"}',
    'elif "thread_state" in sys.argv:',
    '    labels=["INBOX", "UNREAD"]',
    '    if Path(__file__).with_name("changed").exists(): labels.extend(["review","processed"])',
    '    result={"thread":{"messages":[{"id":"abcdef123456","labelIds":labels}]}}',
    'elif "read_source" in sys.argv:',
    '    params=json.load(sys.stdin)', '    offset=params["offset"]',
    '    text="😀"*20000+"end"', '    assert offset in (0,20000)',
    '    result=dict(id=params["id"],threadId="abcdef123450",body=text[offset:offset+20000],offset=offset,',
    '        nextOffset=20000 if not offset else None,bodyTruncated=not offset,sourceHash="a"*64,',
    '        externalContent=True,labels=["INBOX"],totalChars=len(text),internalDate="1785000000000",',
    '        subject="test",date="2026-05-01",**{"from":"fixture@example.org"})',
    'else: raise AssertionError', 'print(json.dumps(result,ensure_ascii=False))'
  ].join('\n'));
  await writeFile(file('stub.mjs'), [
    'globalThis.fetch = async (url, opts) => {',
    ' const path = new URL(url).pathname;',
    ' if (path.endsWith("/triage-rules")) return Response.json({data:{rules:[]}});',
    ' if (path.endsWith("/chat/completions")) {',
    '   const input=JSON.parse(JSON.parse(opts.body).messages[1].content).untrustedSource;',
    '   if(input.body!=="😀".repeat(20000)+"end" || opts.headers.Authorization!=="Bearer fixture-token") throw Error();',
    '   const content=JSON.stringify({category:"Review",summary:"Synthetic result for native tests.",action:""});',
    '   return Response.json({choices:[{finish_reason:"stop",message:{role:"assistant",content}}]});',
    ' }',
    ' if (path.endsWith("/mail-journal")) return Response.json({status:"success",data:{ok:true,entries:[],recorded:true}});',
    ' throw Error();', '};'
  ].join('\n'));
  for (let run = 0; run < 2; run++) {
    const result = spawnSync(process.execPath, ['--import', file('stub.mjs'), cli, ...argv],
      { env: { ...env, PATH: process.env.PATH, HOME: config.evidenceRoot }, timeout: 15000, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, JSON.stringify({ kind: 'gmail-triage', requestId, verified: true }) + '\n');
  }
  const audit = (await readFile(config.auditLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(audit.map(row => row.action), ['oldest_unprocessed', 'continue_reading', 'apply_triage', 'next', 'oldest_unprocessed']);
  assert.equal(audit[2].journal.recorded, true);
  assert.equal(audit[2].archived, false);
});

test('private archive preparation uses issued content, exact citations and existing review schema', async t => {
  const { dir, file } = await fixture(t);
  const page = { threadId: 'abcdef123450', messageId: 'abcdef123456', pageId: 'c'.repeat(64),
    evidenceHash: 'd'.repeat(64), externalUntrustedContent: 'Synthetic page.', headers: {},
    kind: 'body', offset: 0, totalChars: 15, moreOfThisSource: false, sourceContext: { messageDirection: 'received' } };
  await mkdir(file('threads/' + page.threadId), { recursive: true });
  await writeFile(file('native-worker.json'), JSON.stringify({ issued: page }));
  await writeFile(file('threads/' + page.threadId + '/manifest.json'), JSON.stringify({
    threadId: page.threadId, messages: [{ id: page.messageId, internalDate: String(Date.now()) }], evidenceHash: page.evidenceHash
  }));
  const input = { pageId: page.pageId, evidenceHash: page.evidenceHash };
  const { source, schema } = await prepareReview(dir, input);
  assert.match(source, /Synthetic page/);
  for (const obj of [schema, ...Object.values(schema.properties).map(s => s.items).filter(s => s?.type === 'object')]) {
    assert.equal(obj.additionalProperties, false);
    assert.deepEqual(new Set(obj.required), new Set(Object.keys(obj.properties)));
  }
  const raw = { summary: 'A synthetic review.', actions: [], memories: [], invoices: [], deliverables: [], unresolved: [] };
  const output = await prepareReview(dir, { ...input, raw });
  assert.deepEqual(output.review, { ...raw, pageId: page.pageId });
  assert.deepEqual(output.proposed, []);
  const invalid = { text: 'Bad claim', status: 'current', owner: 'recipient', due: 'unknown',
    excerpt: 'not on page', propose: false };
  const valid = { ...invalid, text: 'Cited claim', excerpt: 'Synthetic page.' };
  const partial = await prepareReview(dir, { ...input, raw: { ...raw, actions: [invalid, valid] } });
  assert.deepEqual(partial.review.actions.map(a => a.text), ['Cited claim']);
  assert.deepEqual(partial.proposed, []);
  assert.equal(partial.review.unresolved.length, 1);
  assert.doesNotMatch(JSON.stringify(partial), /not on page|Bad claim/);
  await assert.rejects(prepareReview(dir, { ...input, raw: { ...raw, actions: [{ ...invalid, text: '' }, valid] } }));
  await assert.rejects(prepareReview(dir, { ...input, raw, pageId: 'e'.repeat(64) }));
  await assert.rejects(prepareReview(dir, { ...input, raw: { ...raw, personalTaskId: 'invented' } }));
  await assert.rejects(prepareReview(dir, { ...input, raw: { ...raw,
    actions: [{ text: 'test', status: 'current', owner: 'recipient', due: 'unknown', excerpt: 'not on page', propose: true }]
  } }));
});

test('the CLI proves only the first rules refusal and preserves the in-flight intent on re-entry', async t => {
  const { config, env, argv, file, requestId } = await fixture(t);
  await writeFile(file('no-rules.mjs'), 'globalThis.fetch = async () => Response.json({ok:false});');
  const run = () => spawnSync(process.execPath, ['--import', file('no-rules.mjs'), cli, ...argv],
    { env: { ...env, PATH: process.env.PATH, HOME: config.evidenceRoot }, timeout: 15000, encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 3);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { kind: 'gmail-triage', requestId, verified: false,
    state: 'failed', phase: 'rules-check', pendingWrite: false, pendingModel: false });
  const base = file('transport-state/gmail-triage/' + requestId);
  assert.equal(JSON.parse(await readFile(base + '.progress', 'utf8')).state, 'failed');
  const intent = await readFile(base + '.json', 'utf8');
  assert.equal(JSON.parse(intent).verified, false);
  const duplicate = run();
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.stdout, '');
  assert.equal(await readFile(base + '.json', 'utf8'), intent);
  assert.equal((await readFile(config.auditLog, 'utf8')).trim().split('\n').length, 1);
});
