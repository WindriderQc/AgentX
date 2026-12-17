import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailTools } from './mail.mjs';

const id = '1111111111111111', threadId = '2222222222222222', hash = 'a'.repeat(64);
const page = { id, threadId, kind: 'message', labels: ['INBOX'], sourceHash: hash, sourceMessageCount: 1,
  originalPath: '/private/original', textPath: '/private/text', totalChars: 4,
  offset: 0, body: 'A🌲', bodyTruncated: true, nextOffset: 2 };
const config = { account: 'synthetic', evidenceRoot: '/private/consult', evidenceHelperPath: '/reader.py' };

function fixture(...answers) {
  const calls = [];
  const [search, read] = createMailTools({ config, run: async (command, native) => {
    calls.push({ command, native });
    const result = answers.shift();
    if (result instanceof Error) throw result;
    return result;
  } });
  return { search: search.execute, read: read.execute, calls };
}

test('metadata-only searches preserve Gmail pagination and block sending', async () => {
  const { search, calls } = fixture({ messages: [{ id, threadId, body: 'private' }, { id, threadId, labels: ['DRAFT'] }],
    nextPageToken: 'next' }, { messages: null }, { threads: [{ id: threadId }] });
  const first = await search({ query: 'in:inbox', max: 2 });
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].id, id);
  assert.equal(first.messages[0].body, undefined);
  const next = await search({ query: 'in:inbox', max: 2, pageToken: first.nextPageToken });
  assert.deepEqual(next.messages, []);
  assert.equal((await search({ query: '-label:old', scope: 'threads' })).threads[0].id, threadId);
  for (const { command: { args }, native } of calls) {
    assert.equal(native.account, 'synthetic');
    for (const flag of ['--readonly', '--gmail-no-send', '--wrap-untrusted']) assert.ok(args.includes(flag));
    assert.ok(!args.includes('--include-body'));
  }
  assert.ok(calls[0].command.args.includes('--enable-commands-exact=gmail.messages.search'));
  assert.ok(calls[0].command.args.includes('(in:inbox) -in:drafts'));
  assert.ok(calls[1].command.args.includes('--page=next'));
  assert.ok(calls[2].command.args.includes('--enable-commands-exact=gmail.search'));
  assert.ok(calls[2].command.args.includes('(-label:old) -in:drafts'));
});

test('message continuation pins the native source and preserves Unicode offsets without sharing triage state', async () => {
  const lastPage = { ...page, offset: 2, body: 'é!', bodyTruncated: false, nextOffset: null };
  const { read, calls } = fixture(page, lastPage, { ...lastPage, sourceHash: 'b'.repeat(64) });
  const request = { kind: 'message', id, size: 2 };
  const first = await read(request);
  const rest = { ...request, offset: first.nextOffset, sourceHash: first.sourceHash };
  const last = await read(rest);
  assert.equal(first.body + last.body, 'A🌲é!');
  assert.equal(last.nextOffset, null);
  assert.equal(last.externalContent, true);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.deepEqual(calls[0].command.args, ['/reader.py', '--root', '/private/consult', 'read_source']);
  assert.deepEqual(JSON.parse(calls[1].command.stdin), rest);
  await assert.rejects(read(rest));
});

test('thread checks every message for drafts and rejects changed membership counts', async () => {
  const state = { thread: { messages: [{ id, labelIds: [] }, { id: threadId, labelIds: [] }] } };
  const thread = { ...page, kind: 'thread', id: threadId, sourceMessageCount: 2 };
  const request = { kind: 'thread', id: threadId, size: 2 };
  const { read, calls } = fixture(state, thread, state, { ...thread, sourceMessageCount: 1 }, state);
  assert.equal((await read(request)).body, page.body);
  assert.deepEqual(calls[0].command.args.slice(-2), ['thread_state', threadId]);
  await assert.rejects(read(request));
  state.thread.messages[1].labelIds.push('DRAFT');
  await assert.rejects(read(request));
  assert.equal(calls.length, 5);
});

test('rejects unsupported operations, options and unpinned continuations before dispatch', async () => {
  const { search, read, calls } = fixture();
  for (const query of [' --include-body', '-h', ' ', 'foo\n--account=other']) await assert.rejects(search({ query }));
  for (const change of [{ kind: 'draft' }, { id: '--format=raw' }, { id: '../secret' }, { offset: 2 },
    { size: 20001 }, { sourceHash: 'wrong' }]) await assert.rejects(read({ id, kind: 'message', ...change }));
  assert.equal(calls.length, 0);
});

test('fails closed on unverified pages, malformed searches and private provider errors', async () => {
  for (const change of [{ sourceHash: 'b'.repeat(64) }, { id: threadId }, { offset: 1 }, { nextOffset: 3 },
    { bodyTruncated: false }, { labels: ['DRAFT'] }]) {
    const { read } = fixture({ ...page, ...change });
    await assert.rejects(read({ kind: 'message', id, size: 2, sourceHash: hash }));
  }
  const { search } = fixture({ ok: true, output: 'private' }, new Error('private provider details'));
  await assert.rejects(search({ query: 'in:sent' }));
  await assert.rejects(search({ query: 'in:sent' }), error => !error.message.includes('private'));
});
