import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ScheduledRulesUnavailable } from '../openclaw/gmail-secretary/lib/triage-rules.js';
import { dispatch } from './run.mjs';
import { runTriage } from './triage.mjs';

const threadId = 'thread001', messageId = 'message01', sourceHash = 'a'.repeat(64);
const body = 'Private synthetic content';
const occurredAt = '2030-01-01T00:00:00Z';
const page = { threadId, messageId, pageId: 'b'.repeat(64), evidenceHash: 'c'.repeat(64),
  externalUntrustedContent: body, headers: { from: 'sender', date: occurredAt } };
const reject = () => { throw Error(body); };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'triage-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = randomUUID();
  const params = { requestId, config: { evidenceRoot: root } };
  const receipts = path.join(root, 'transport-state', 'gmail-triage', requestId);
  const outbox = path.join(root, 'transport-state', 'gmail-journal-outbox');
  await mkdir(outbox, { recursive: true });
  const read = async ext => JSON.parse(await readFile(receipts + ext, 'utf8'));
  const mail = {
    async gmail(name, arg) {
      if (name === 'backlog_next') return { mode: arg.mode, status: 'ready', autoTriaged: [], journalDelivery: { pending: 0 },
        message: { threadId, id: messageId, sourceHash, totalChars: body.length, labels: ['INBOX'], body, externalContent: true,
          bodyTruncated: false, nextOffset: null } };
      if (name === 'apply_triage') return { ok: true, scope: 'message', messageId, threadId, category: 'FYI',
        archived: false, journal: { recorded: true }, labels: ['Secretary/Processed', 'Secretary/FYI'] };
      if (arg.action === 'next') return { outcome: 'ready', page };
      reject();
    },
    reading: () => ({ complete: true, messageId, threadId, sourceHash, totalChars: body.length, readTo: body.length, occurredAt }),
    infer: () => ({ category: 'FYI', summary: body, action: '' }),
    prepare: input => input.raw ? reject() : { source: page },
    mcp: reject
  };
  return { mail, read, outbox, requestId, run: () => dispatch(params, mark => runTriage(mail, mark)) };
}

test('after a verified classification, rejected extraction closes only this pass with no replay or mail content', async t => {
  const { run, read, requestId } = await fixture(t);
  assert.deepEqual(await run(), { kind: 'gmail-triage', requestId, verified: false, state: 'failed',
    phase: 'review-validation', pendingWrite: false, pendingModel: false });
  const progress = await read('.progress');
  assert.equal(progress.stats.classified, 1);
  assert.equal(progress.state, 'failed');
  assert.equal((await read('.json')).verified, false);
  assert.ok(!JSON.stringify(progress).includes(body));
  await assert.rejects(run());
  assert.deepEqual(await read('.progress'), progress);
});

test('a rejected completed classification is distinguishable from lost inference', async t => {
  const { run, mail } = await fixture(t);
  mail.infer = () => ({ category: 'invented' });
  assert.equal((await run()).phase, 'classification-validation');
});

test('only the exact initial rules refusal with an unchanged empty outbox is terminal', async t => {
  for (const variant of ['clean', 'prior', 'changed', 'lookalike']) {
    const { mail, outbox, run } = await fixture(t);
    if (variant === 'prior') await writeFile(path.join(outbox, 'pending.json'), '{}');
    mail.gmail = async () => {
      if (variant === 'changed') await writeFile(path.join(outbox, 'cursor.json'), '{}');
      if (variant === 'lookalike') throw Error('Scheduled Gmail triage requires a verified set of Core rules');
      throw new ScheduledRulesUnavailable();
    };
    if (variant === 'clean') assert.equal((await run()).phase, 'rules-check');
    else await assert.rejects(run());
  }
});

test('no lost selection, record, write or model response can be certified as a safe failure', async t => {
  for (const phase of ['recent-selection', 'classification-inference', 'email-card', 'apply-labels', 'issue-page',
    'review-inference', 'task-proposal', 'record-review', 'journal', 'queued', 'outbox']) {
    const { mail, read, run, outbox } = await fixture(t);
    const lookup = mail.gmail;
    mail.gmail = async (name, arg) => {
      if (phase === 'recent-selection' || (phase === 'apply-labels' && name === 'apply_triage')
          || (phase === 'issue-page' && arg.action === 'next')) reject();
      const reply = await lookup(name, arg);
      if (phase === 'journal' && reply.journalDelivery) reply.journalDelivery.pending = 1;
      if (phase === 'queued' && reply.journal) reply.journal = { queued: true };
      if (phase === 'outbox' && reply.journal) await writeFile(path.join(outbox, 'pending.json'), '{}');
      return reply;
    };
    if (phase === 'classification-inference') mail.infer = reject;
    if (phase === 'review-inference') {
      const infer = mail.infer;
      mail.infer = input => input.source === page ? reject() : infer(input);
    }
    if (phase === 'email-card') mail.infer = () => ({ category: 'Urgent', summary: body, action: 'Review' });
    if (phase === 'record-review' || phase === 'task-proposal') {
      mail.prepare = input => input.raw ? { review: { pageId: page.pageId,
        actions: [{ messageId, text: 'Check', excerpt: body }] }, proposed: phase === 'task-proposal' ? [0] : [] } : {};
      mail.mcp = name => name === 'list_personal_tasks' ? { tasks: [], count: 0, hasMore: false, nextOffset: null } : reject();
    }
    await assert.rejects(run(), undefined, phase);
    const progress = await read('.progress');
    assert.equal(progress.state, 'unknown', phase);
    assert.equal(progress.phase, ['journal', 'queued', 'outbox'].includes(phase) ? 'review-validation' : phase);
    assert.equal(progress.pendingModel, phase.endsWith('inference'));
    if (!progress.pendingModel) assert.equal(progress.pendingWrite, true);
    await assert.rejects(run());
  }
});

test('after recent and page selection, an oldest rules refusal still requires a clean outbox', async t => {
  const { mail, run } = await fixture(t);
  mail.gmail = (name, args) => {
    if (name === 'evidence') return { outcome: 'empty' };
    if (args.mode === 'oldest') throw new ScheduledRulesUnavailable();
    return { mode: 'recent', status: 'empty', message: null, autoTriaged: [], journalDelivery: { pending: 0 } };
  };
  assert.equal((await run()).phase, 'rules-check');
});

test('invalid output returned by a completed turn never advances the page', async t => {
  const { mail, run } = await fixture(t);
  const classify = mail.infer;
  mail.infer = input => input.source === page ? null : classify(input);
  assert.equal((await run()).phase, 'review-validation');
});
