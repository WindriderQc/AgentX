import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import { createMailActions } from './mail-actions.mjs';

const draft = { to: 'a+test@example.org', subject: 'Résultat', body: 'Bonjour,\n\nRésumé.\n' };
const thread = { threadId: '1870abcdef123456', label: 'À vérifier' };
const userLabel = { id: 'Label_31', type: 'user', name: thread.label };
const messages = [
  { id: 'msg-a', labelIds: ['INBOX', 'UNREAD', 'Label_3'] },
  { id: 'msg-b', labelIds: [userLabel.id] }
];
const tagged = [{ id: 'msg-a', labelIds: [userLabel.id, 'UNREAD', 'INBOX', 'Label_3'] }, messages[1]];

function fixture(...responses) {
  const commands = [];
  const tools = createMailActions({
    config: { account: 'fixture@example.org' },
    run: async command => {
      commands.push(command);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    }
  });
  return { commands, ...Object.fromEntries(tools.map(tool => [tool.name, tool])) };
}

test('strict schemas and direct execution reject extra, hidden and inherited arguments before dispatch', async () => {
  const f = fixture();
  const ajv = new Ajv({ ownProperties: true });
  for (const [tool, valid] of [[f.gmail_create_draft, draft], [f.gmail_label_thread, thread]]) {
    const validate = ajv.compile(tool.inputSchema);
    assert.equal(validate(valid), true);
    for (const key of ['bcc', 'cc', 'send', 'replyAll', 'attachments', 'bodyHtml', 'args', 'query',
      'ids', 'removeLabels', 'approved', 'account', 'constructor', '__proto__']) {
      const extra = { ...valid, [key]: true };
      assert.equal(validate(extra), false);
      await assert.rejects(tool.execute(extra), /Invalid Gmail/);
    }
    for (const args of [null, [], {}, { ...valid, [Symbol('evasive')]: 1 },
      Object.assign(Object.create({ action: 'archive' }), valid),
      Object.defineProperty({ ...valid }, 'force', { value: true }),
      Object.defineProperty({ ...valid }, Object.keys(valid)[0], { get() { throw new Error('read accessor'); } })]) {
      await assert.rejects(tool.execute(args), /Invalid Gmail/);
    }
  }
  assert.deepEqual(f.commands, []);
});

test('a single confirmed plain-text draft uses no-send mode and returns only the provider id', async () => {
  for (const response of [{ draftId: 'r-42' }, { draft: { id: 'r-42' } }, { id: 'r-42' }]) {
    const f = fixture({ ...response, privateContent: 'never echo' });
    assert.deepEqual(await f.gmail_create_draft.execute(draft), { draftId: 'r-42' });
    assert.deepEqual(f.commands, [{
      args: ['--gmail-no-send', '--no-input', '--json', '--results-only', '--wrap-untrusted',
        '--enable-commands-exact=gmail.drafts.create', '--account=fixture@example.org',
        'gmail', 'drafts', 'create', '--to=' + draft.to, '--subject=' + draft.subject, '--body-file=-'],
      stdin: draft.body
    }]);
  }
});

test('invalid recipients, header injection, empty or hidden content and flags never reach Gmail', async () => {
  const f = fixture();
  for (const override of [{ to: [draft.to] }, { to: 'two@example.org,' + draft.to }, { to: '--bcc=' + draft.to },
    { to: draft.to + '\nbcc:x' }, { to: 'x..y@example.org' }, { to: 'a@-example.org' }, { to: '' },
    { subject: 'OK\r\nBcc: test' }, { subject: '  ' }, { subject: '--attach=file' }, { subject: 'a'.repeat(201) },
    { body: '\n\t' }, { body: 'a\u0000' }, { body: 'a\u202e' }, { body: '  --send' }, { body: '-f path' },
    { body: 'a'.repeat(16001) }]) {
    await assert.rejects(f.gmail_create_draft.execute({ ...draft, ...override }), /Invalid Gmail/);
  }
  assert.deepEqual(f.commands, []);
});

test('uncertain draft outcome never returns success, leaks diagnostics or retries', async () => {
  for (const response of [new Error('private'), null, { ok: true }, { id: 'private contents' },
    { id: 'r-42', sent: true }, { id: 'r-42', message: { labelIds: ['SENT'] } },
    { id: 'r-42', ok: false }, { draftId: 'r-42', error: 'private' }, { draftId: 123 }]) {
    const f = fixture(response);
    await assert.rejects(f.gmail_create_draft.execute(draft), {
      message: 'Gmail change not confirmed. Check the mailbox before retrying.'
    });
    assert.equal(f.commands.length, 1);
  }
});

test('one additive label operation verifies all message states without changing triage', async () => {
  const f = fixture([userLabel], { thread: { messages } }, { ok: true },
    { labels: [userLabel] }, { thread: { messages: [...tagged].reverse() } });
  const args = { ...thread };
  const proof = f.gmail_label_thread.execute(args);
  args.label = 'TRASH';
  args.threadId = 'bbbbbbbb';
  assert.deepEqual(await proof, { ...thread, messageCount: 2 });
  assert.equal(f.commands.length, 5);
  for (const read of [f.commands[0], f.commands[3]]) {
    assert.ok(read.args.includes('--readonly'));
    assert.ok(read.args.includes('--enable-commands-exact=gmail.labels.list'));
  }
  for (const check of [f.commands[1], f.commands[4]]) {
    assert.equal(check.program, 'python3');
    assert.deepEqual(check.args.slice(-2), ['thread_state', thread.threadId]);
  }
  assert.deepEqual(f.commands[2].args, ['--gmail-no-send', '--no-input', '--json', '--results-only',
    '--wrap-untrusted', '--enable-commands-exact=gmail.labels.modify', '--account=fixture@example.org',
    'gmail', 'labels', 'modify', thread.threadId, '--add=' + thread.label]);
});

test('no rewrite if every message already has the requested label', async () => {
  const f = fixture([userLabel], { thread: { messages: tagged } });
  assert.deepEqual(await f.gmail_label_thread.execute(thread), { ...thread, messageCount: 2 });
  assert.equal(f.commands.length, 2);
});

test('label action refuses reserved labels, IDs, CSV, flags and selectors before dispatch', async () => {
  const f = fixture();
  for (const label of ['Secretary/Processed', 'Processed', 'SECRETARY', 'Label_345', 'SPAM', 'ſpam',
    'Trash', 'STARRED', 'İNBOX', 'drafts', 'important', 'UNREAD', 'SENT', 'CHAT', 'CATEGORY_UPDATES',
    'Review,TRASH', 'Review\n', 'Review ', '--remove=INBOX', 'X\u0085Spam', 'A\u200dB', 'a'.repeat(65)]) {
    await assert.rejects(f.gmail_label_thread.execute({ ...thread, label }), /Invalid Gmail/);
  }
  for (const threadId of ['--force', 'a,b', 'in:inbox', '', 'abcdef012345,0123456789abcdef']) {
    await assert.rejects(f.gmail_label_thread.execute({ ...thread, threadId }), /Invalid Gmail/);
  }
  assert.equal(f.commands.length, 0);
});

test('missing, ambiguous, system or opaque label mapping cannot authorize a write', async () => {
  for (const labels of [[], [userLabel, { ...userLabel, name: 'Secretary/Processed' }],
    [userLabel, { ...userLabel, name: 'À Vérifier', id: 'Label_40' }],
    [{ ...userLabel, type: 'system' }], [{ ...userLabel, id: 'INBOX' }], [{ name: thread.label }]]) {
    const f = fixture(labels);
    await assert.rejects(f.gmail_label_thread.execute(thread), /not confirmed/);
    assert.equal(f.commands.length, 1);
  }
});

test('unsafe, incomplete or inconsistent thread metadata prevents the write', async () => {
  for (const state of [{}, { messages: [] }, { id: 'different', messages }, { messages: [messages[0], messages[0]] },
    { messages: [{ id: 'no-labels' }] }, ...['DRAFT', 'SPAM', 'TRASH'].map(id =>
      ({ messages: [...messages, { id: 'last', labelIds: [id] }] }))]) {
    const f = fixture([userLabel], { thread: state });
    await assert.rejects(f.gmail_label_thread.execute(thread), /not confirmed/);
    assert.equal(f.commands.length, 2);
  }
});

test('provider failures, remapping and any concurrent message or label changes invalidate proof', async () => {
  for (const after of [messages, [tagged[0]], [...tagged, { id: 'new', labelIds: [] }],
    [{ id: 'msg-a', labelIds: [userLabel.id] }, messages[1]]]) {
    const f = fixture([userLabel], { thread: { messages } }, { ok: true }, [userLabel], { thread: { messages: after } });
    await assert.rejects(f.gmail_label_thread.execute(thread), /not confirmed/);
    assert.equal(f.commands.length, 5);
  }
  for (const changes of [[new Error('private')], [{ ok: false }], [{ ok: true }, [{ ...userLabel, id: 'Label_2' }]]]) {
    const f = fixture([userLabel], { thread: { messages } }, ...changes);
    await assert.rejects(f.gmail_label_thread.execute(thread), /not confirmed/);
    assert.equal(f.commands.length, 2 + changes.length);
  }
});
