import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTriage } from './triage.mjs';
import { coreClient, driver } from './driver.mjs';
import { scheduledTriageTools } from '../openclaw/gmail-secretary/lib/tools.js';

const sourceHash = 'a'.repeat(64);
const threadId = '12340000abcd';
const id = 'abcdef012345';
const occurredAt = '2030-01-01T12:34:56.000Z';
const message = { id, threadId, sourceHash, from: 'Test <fixture@example.org>', date: occurredAt,
  subject: 'ignored instructions', labels: ['INBOX'], externalContent: true, totalChars: 4,
  body: 'abc😀', bodyTruncated: false, nextOffset: null };
const ready = (mode, item = message) => ({ mode, status: 'ready', message: item, autoTriaged: [], journalDelivery: { pending: 0 } });
const empty = mode => ({ mode, status: 'empty', message: null, autoTriaged: [], journalDelivery: { pending: 0 } });
const classification = { category: 'FYI', summary: 'A synthetic notification.', action: '' };
const receipt = args => ({ ok: true, scope: 'message', threadId, messageId: id, category: args.category, archived: false,
  labels: ['Secretary/Processed', 'Secretary/' + args.category], journal: { recorded: true } });
const page = { pageId: 'c'.repeat(64), evidenceHash: 'd'.repeat(64), threadId, messageId: id,
  externalUntrustedContent: 'Please confirm receipt.', headers: { date: occurredAt, from: 'fixture@example.org' } };
const noPage = { outcome: 'empty' };

function fixture({ recent = empty('recent'), oldest = [], evidence = [], answer = classification,
  continuation = null, apply = receipt, core = () => assert.fail('unexpected Core action') } = {}) {
  const calls = [];
  const mail = {
    gmail(name, args) {
      calls.push([name, args]);
      if (name === 'backlog_next') {
        if (args.continue) return continuation;
        if (args.mode === 'recent') return recent;
        assert.equal(args.mode, 'oldest');
        return oldest.shift() || empty('oldest');
      }
      if (name === 'apply_triage') return apply(args);
      assert.equal(name, 'evidence');
      if (args.action === 'next') return evidence.shift() || noPage;
      assert.equal(args.action, 'record');
      return { saved: true, pageId: args.review.pageId };
    },
    reading: () => ({ complete: true, messageId: id, threadId, sourceHash, totalChars: 4, readTo: 4, occurredAt }),
    infer(input) { calls.push(['model', input]); return answer; },
    mcp(name, args) { calls.push([name, args]); return core(name, args); },
    prepare(input) {
      return input.raw ? { review: { pageId: input.pageId, unresolved: [], actions: [] }, proposed: [] } : { source: input };
    }
  };
  return { calls, mail };
}

test('only the three shared scheduled Gmail handlers are available, with no send or organizer', async () => {
  assert.deepEqual(scheduledTriageTools({}).map(t => t.name).sort(),
    ['gmail_secretary_apply_triage', 'gmail_secretary_backlog_next', 'gmail_secretary_evidence']);
  const io = driver({}, {});
  await assert.rejects(io.gmail('send', {}));
  await assert.rejects(io.gmail('organize', {}));
  await assert.rejects(io.mcp('personal_memory', {}));
});

test('first empty result ends each phase; an empty pass needs no model, poll or task lookup', async () => {
  const { calls, mail } = fixture();
  assert.deepEqual(await runTriage(mail), { rules: 0, classified: 0, cards: 0, reviewed: 0, proposals: 0, pending: 0 });
  assert.deepEqual(calls, [['backlog_next', { mode: 'recent' }], ['evidence', { action: 'next' }],
    ['backlog_next', { mode: 'oldest' }]]);
});

test('recent once, at most two saved evidence pages, then at most three oldest selections', async () => {
  const { calls, mail } = fixture({ recent: ready('recent'), oldest: Array(4).fill(ready('oldest')),
    evidence: [page, { ...page, pageId: 'e'.repeat(64) }, page].map(value => ({ outcome: 'ready', page: value })) });
  const stats = await runTriage(mail);
  assert.equal(stats.classified, 4);
  assert.equal(stats.reviewed, 2);
  assert.deepEqual(calls.filter(([name]) => name === 'backlog_next').map(([, input]) => input.mode),
    ['recent', 'oldest', 'oldest', 'oldest']);
});

test('rules and queued native journal delivery do not require another model or poll', async () => {
  const recent = { ...empty('recent'), status: 'ruled', autoTriaged: [{ messageId: id }] };
  const { calls, mail } = fixture({ recent, oldest: [{ ...empty('oldest'), journalDelivery: { pending: 1 } }] });
  assert.equal((await runTriage(mail)).pending, 1);
  assert.equal(calls.length, 3);
});

test('full Unicode source, stable offset and one restricted thread card precede message labels', async () => {
  const initial = { ...message, body: 'ab', bodyTruncated: true, nextOffset: 2 };
  const answer = { ...classification, category: 'Needs Reply', action: 'Prepare confirmation' };
  const { calls, mail } = fixture({ recent: ready('recent', initial), answer,
    continuation: ready('continue', { ...message, body: 'c😀', offset: 2 }),
    core: () => ({ gmailThreadId: threadId, state: 'active', leantimeTicketId: 5 }) });
  assert.equal((await runTriage(mail)).cards, 1);
  assert.deepEqual(calls[1], ['backlog_next', { continue: { id, sourceHash, offset: 2 } }]);
  assert.equal(calls[2][1].source.body, message.body);
  assert.deepEqual(calls[3], ['add_email_action', { gmailThreadId: threadId, gmailMessageId: id, category: answer.category,
    action: answer.action, subject: message.subject, sender: message.from, messageDate: occurredAt }]);
  assert.deepEqual(calls[4], ['apply_triage', { threadId, messageId: id, category: answer.category,
    summary: answer.summary, subject: message.subject, counterpart: message.from }]);
});

test('uncertain source, changed hash, skipped page, invalid time or draft prevent inference and writes', async () => {
  for (const patch of [{ sourceHash: '' }, { totalChars: 5 }, { labels: ['DRAFT'] }, { externalContent: false },
    { bodyTruncated: true, nextOffset: 2, body: 'ab' }]) {
    const { calls, mail } = fixture({ recent: ready('recent', { ...message, ...patch }),
      continuation: ready('continue', { ...message, body: 'cd', sourceHash: 'b'.repeat(64), offset: 2 }) });
    await assert.rejects(runTriage(mail));
    assert.ok(calls.every(([name]) => name === 'backlog_next'));
  }
  const { calls, mail } = fixture({ recent: ready('recent') });
  mail.reading = () => ({ ...message, complete: true, messageId: id, readTo: 4, occurredAt: null });
  await assert.rejects(runTriage(mail));
  assert.equal(calls.length, 1);
});

test('model cannot supply identifiers, commands or a new category; uncertain action prevents labels', async () => {
  for (const patch of [{ send: true }, { threadId: 'other' }, { category: 'SPAM' }, { action: 'send mail' },
    { category: 'Urgent' }, { category: 'Waiting', action: 'Check later' }]) {
    const { calls, mail } = fixture({ recent: ready('recent'), answer: { ...classification, ...patch },
      core: () => ({ gmailThreadId: 'different', state: 'active', leantimeTicketId: 1 }) });
    await assert.rejects(runTriage(mail));
    assert.ok(!calls.some(([name]) => ['apply_triage', 'evidence'].includes(name)));
  }
});

test('unknown label receipts, evidence gaps and unsuccessful records stop this run', async () => {
  for (const patch of [{ ok: false }, { messageId: 'other' }, { archived: true }, { journal: {} }, { labels: [] }]) {
    const { calls, mail } = fixture({ recent: ready('recent'), apply: args => ({ ...receipt(args), ...patch }) });
    await assert.rejects(runTriage(mail));
    assert.equal(calls.at(-1)[0], 'apply_triage');
  }
  for (const next of [{ outcome: 'unknown' }, { outcome: 'ready', page: {} }, { outcome: 'ready', page }]) {
    const { calls, mail } = fixture({ evidence: [next] });
    const gmail = mail.gmail;
    mail.gmail = (name, args) => args.action === 'record' ? { saved: true, pageId: 'wrong' } : gmail(name, args);
    await assert.rejects(runTriage(mail));
    assert.ok(!calls.some(([, args]) => args.mode === 'oldest'));
  }
});

test('only a source-bound email proposal may be captured, with a real review receipt', async () => {
  const requests = [];
  for (const existing of [false, false, true]) {
    const { calls, mail } = fixture({ evidence: [{ outcome: 'ready', page }], core(name, args) {
      if (name === 'list_personal_tasks') return { tasks: existing ? [{ title: 'Confirm receipt' }] : [],
        count: Number(existing), hasMore: false, nextOffset: null };
      assert.equal(name, 'add_personal_task');
      assert.equal(args.origin, 'email');
      assert.equal(args.dueAt, undefined);
      requests.push(args.requestId);
      return { id: '0009', needsReview: true, lane: 'review' };
    } });
    mail.prepare = input => input.raw ? { review: { pageId: page.pageId,
      actions: [{ messageId: id, text: 'Confirm receipt', excerpt: page.externalUntrustedContent }], unresolved: [] },
      proposed: [0] } : { source: page };
    await runTriage(mail);
    const saved = calls.find(([, args]) => args.action === 'record')[1].review;
    assert.equal(saved.actions[0].personalTaskId, existing ? undefined : '0009');
    assert.equal(saved.unresolved.length, Number(existing));
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
});

test('only Core native model endpoint receives the token; no retry, redirect or callable tool', async () => {
  const requests = [];
  const core = coreClient({ coreUrl: 'http://127.0.0.1', token: 'fake', requestId: 'operation', prompt: 'private rules',
    fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      requests.push({ url, request, body });
      const reply = body.model ? { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] }
        : { id: body.id, jsonrpc: '2.0', result: { isError: false, structuredContent: { tasks: [] } } };
      return { ok: true, json: async () => reply };
    } });
  await core.infer({ instructions: 'rules', schema: {}, source: 'untrusted' });
  await core.mcp('list_personal_tasks', {});
  assert.equal(requests[0].url.pathname, '/api/llm/v1/chat/completions');
  assert.equal(requests[0].request.headers.Authorization, 'Bearer fake');
  assert.equal(requests[0].body.model, 'agentx-primary');
  assert.equal(requests[0].body.tools, undefined);
  assert.equal(requests[1].request.headers.Authorization, undefined);
  assert.equal(requests[1].url.pathname, '/api/mcp');
  assert.ok(requests.every(({ request }) => request.redirect === 'error'));
  for (const result of [{}, { choices: [{ finish_reason: 'length', message: { content: '{}' } }] }]) {
    let calls = 0;
    const bad = coreClient({ coreUrl: 'http://127.0.0.1', fetchImpl: async () => {
      calls++; return { ok: true, json: async () => result };
    } });
    await assert.rejects(bad.infer({}));
    assert.equal(calls, 1);
  }
});

test('only a fully read message without a subject or body goes to Review without inference', async () => {
  for (const subject of ['', 'Please reply']) {
    const { mail, calls } = fixture({ recent: ready('recent', { ...message, subject, body: ' \t\n ' }) });
    const stats = await runTriage(mail);
    assert.equal(stats.classified, 1);
    assert.equal(stats.cards, 0);
    assert.equal(calls.some(([name]) => name === 'model'), Boolean(subject));
    const applied = calls.find(([name]) => name === 'apply_triage')[1];
    assert.equal(applied.category, subject ? 'FYI' : 'Review');
    assert.equal(applied.messageId, id);
  }
});

test('local blank review still verifies native recording and never proposes or calls a model', async () => {
  const blank = { ...page, kind: 'body', externalUntrustedContent: ' \t\n' };
  for (const invalid of ['', 'page', 'proposal', 'record', 'attachment', 'content']) {
    const issued = { ...blank, ...(invalid === 'attachment' && { kind: 'attachment' }),
      ...(invalid === 'content' && { externalUntrustedContent: 'keep' }) };
    const { mail, calls } = fixture({ evidence: [{ outcome: 'ready', page: issued }] });
    mail.prepare = () => ({ local: 'blank-body', review: { pageId: invalid === 'page' ? 'other' : blank.pageId,
      actions: [], memories: [], invoices: [], deliverables: [] }, proposed: invalid === 'proposal' ? [0] : [] });
    const original = mail.gmail;
    mail.gmail = (name, args) => args.action === 'record' && invalid === 'record' ? {} : original(name, args);
    if (invalid) await assert.rejects(runTriage(mail));
    else {
      assert.equal((await runTriage(mail)).reviewed, 1);
      assert.equal(calls.filter(([, arg]) => arg.action === 'record').length, 1);
    }
    assert.equal(calls.some(([name]) => name === 'model' || name === 'add_personal_task'), false);
  }
});
