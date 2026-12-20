import { createHash } from 'node:crypto';
import { ScheduledRulesUnavailable } from '../openclaw/gmail-secretary/lib/triage-rules.js';
import { TRIAGE_CATEGORIES } from '../openclaw/gmail-secretary/lib/backlog.js';

const actions = new Set(['Urgent', 'Needs Reply', 'Waiting']);
const identifier = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,255}$/.test(id);
const hash = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const text = (s, limit) => typeof s === 'string' && s.trim() && s.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(s);
const uncertain = () => { throw new Error('Unconfirmed triage evidence'); };

const classification = {
  instructions: 'Classify this one fully read Gmail message according to the private rules. ' +
    'Use a factual summary of 10 to 1000 characters. action is a short neutral description of the next step ' +
    'for Urgent, Needs Reply or Waiting only. Otherwise action must be the empty string. Never reproduce the body.',
  schema: { type: 'object', required: ['category', 'summary', 'action'], additionalProperties: false, properties: {
    category: { type: 'string', enum: TRIAGE_CATEGORIES }, summary: { type: 'string', minLength: 10, maxLength: 1000 },
    action: { type: 'string', maxLength: 200 }
  } }
};

async function completeMessage(mail, first, mark, stats) {
  const { id, threadId, sourceHash, totalChars, labels } = first;
  if (!identifier(id) || !identifier(threadId) || !hash(sourceHash) || !Number.isSafeInteger(totalChars)
      || totalChars < 0 || !Array.isArray(labels) || labels.some(label =>
        typeof label !== 'string' || /^(?:sent|drafts?|trash|spam|secretary\/processed)$/i.test(label))) uncertain();
  let page = first, offset = 0;
  const chunks = [];
  for (;;) {
    if (page?.id !== id || page.threadId !== threadId || page.sourceHash !== sourceHash
        || page.totalChars !== totalChars || (page.offset ?? 0) !== offset
        || typeof page.body !== 'string' || page.externalContent !== true) uncertain();
    const end = offset + Array.from(page.body).length;
    if (end > totalChars || page.bodyTruncated !== (end < totalChars)
        || page.nextOffset !== (end < totalChars ? end : null)) uncertain();
    chunks.push(page.body);
    if (end === totalChars) break;
    if (end <= offset) uncertain();
    offset = end;
    await mark('continue-reading');
    const response = await mail.gmail('backlog_next', { continue: { id, sourceHash, offset } });
    if (response?.status !== 'ready' || response.mode !== 'continue') uncertain();
    const pending = response.journalDelivery?.pending;
    if (!Number.isSafeInteger(pending) || pending < 0) uncertain();
    stats.pending = pending;
    page = response.message;
  }
  const reading = await mail.reading(threadId, id);
  if (!reading?.complete || reading.threadId !== threadId || reading.messageId !== id
      || reading.sourceHash !== sourceHash || reading.readTo !== totalChars || reading.totalChars !== totalChars
      || !Number.isFinite(Date.parse(reading.occurredAt))) uncertain();
  return { body: chunks.join(''), occurredAt: reading.occurredAt };
}

async function triageOne(mail, mode, stats, mark) {
  // Selection can flush the outbox and apply sender rules before returning.
  await mark(mode === 'recent' ? 'recent-selection' : 'oldest-selection');
  let result;
  try {
    result = await mail.gmail('backlog_next', { mode });
  } catch (error) {
    if (error instanceof ScheduledRulesUnavailable) await mark('rules-check');
    throw error;
  }
  if (result?.mode !== mode || !Array.isArray(result.autoTriaged)
      || !Number.isSafeInteger(result.journalDelivery?.pending) || result.journalDelivery.pending < 0) uncertain();
  stats.pending = result.journalDelivery.pending;
  stats.rules += result.autoTriaged.length;
  if (['empty', 'ruled'].includes(result.status) && result.message === null) return false;
  if (result.status !== 'ready' || !result.message) uncertain();

  const { id, threadId, subject, from, date } = result.message;
  const { body, occurredAt } = await completeMessage(mail, result.message, mark, stats);
  // Neither an untrusted message nor the model can choose the target or timestamp.
  const title = String(subject || '(no subject)').slice(0, 300);
  const sender = String(from || '(unknown sender)').slice(0, 200);
  // A meaningful subject can itself be a request. With neither subject nor
  // body, leave it for human review and retain the normal label/journal proof.
  let answer;
  if (!body.trim() && !String(subject ?? '').trim()) {
    answer = { category: 'Review', summary: 'Courriel sans objet ni texte lisible. Vérification requise.', action: '' };
  } else {
    await mark('classification-inference');
    answer = await mail.infer({ ...classification, source: { from, subject, date, occurredAt, body } });
    await mark('classification-validation');
  }
  const { category, summary, action } = answer ?? {};
  if (!TRIAGE_CATEGORIES.includes(category) || Object.keys(answer).length !== 3
      || !text(summary, 1000) || summary.trim().length < 10
      || (actions.has(category) ? !text(action, 200) : action !== '')) uncertain();

  if (actions.has(category)) {
    // Core serializes and deduplicates the restricted card by Gmail thread.
    await mark('email-card');
    const ticket = await mail.mcp('add_email_action', {
      gmailThreadId: threadId, gmailMessageId: id, category, action, subject: title, sender, messageDate: occurredAt
    });
    if (ticket?.gmailThreadId !== threadId || ticket.state !== 'active'
        || !/^[1-9]\d*$/.test(String(ticket.leantimeTicketId))) uncertain();
    stats.cards++;
  }
  await mark('apply-labels');
  const receipt = await mail.gmail('apply_triage', {
    threadId, messageId: id, category, summary, subject: title, counterpart: sender
  });
  const journal = receipt?.journal;
  if (receipt?.ok !== true || receipt.scope !== 'message' || receipt.threadId !== threadId
      || receipt.messageId !== id || receipt.category !== category || receipt.archived !== false
      || !receipt.labels?.includes('Secretary/Processed') || !receipt.labels.includes('Secretary/' + category)
      || !(journal?.recorded === true || journal?.queued === true ||
        ['already journaled', 'older than the journal retention'].includes(journal?.reason))) uncertain();
  if (journal.queued) stats.pending++;
  stats.classified++;
  return true;
}

function captureId(page, item) {
  // Stable across a repeated quote on the same message or a lost reply.
  const bytes = createHash('sha256').update(JSON.stringify([page.threadId, page.messageId, item.excerpt])).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10),
    bytes.subarray(10, 16)].map(part => part.toString('hex')).join('-');
}

async function propose(mail, page, item) {
  if (!text(item?.text, 200) || item.messageId !== page.messageId || !text(item.excerpt, 200)
      || !page.externalUntrustedContent.includes(item.excerpt) || !text(page.headers?.date, 100)
      || !text(page.headers?.from, 320)) uncertain();
  const link = 'https://mail.google.com/mail/#all/' + page.threadId;
  let offset = 0;
  for (;;) {
    const list = await mail.mcp('list_personal_tasks', { scope: 'all', includeNotes: true, includeDone: true, offset, limit: 100 });
    if (!Array.isArray(list?.tasks) || list.count !== list.tasks.length || list.tasks.length > 100) uncertain();
    if (list.tasks.some(task => task.note?.includes(link) || task.title === item.text)) return null;
    if (list.hasMore === false && list.nextOffset === null) break;
    if (list.hasMore !== true || !list.tasks.length || list.nextOffset !== offset + list.tasks.length) uncertain();
    offset = list.nextOffset;
  }
  const result = await mail.mcp('add_personal_task', {
    title: item.text, origin: 'email', requestId: captureId(page, item),
    note: [link, page.messageId, page.headers.date, page.headers.from, item.excerpt].join('\n')
  });
  if (typeof result?.id !== 'string' || !/^\d+$/.test(result.id)
      || result.needsReview !== true || result.lane !== 'review') uncertain();
  return result.id;
}

async function reviewOne(mail, stats, mark) {
  await mark('issue-page');
  const next = await mail.gmail('evidence', { action: 'next' });
  if (next?.outcome === 'empty' && !next.page) return false;
  const page = next?.page;
  if (next?.outcome !== 'ready' || !hash(page?.pageId) || !hash(page.evidenceHash)
      || !identifier(page.messageId) || !identifier(page.threadId) || typeof page.externalUntrustedContent !== 'string') uncertain();
  const identity = { pageId: page.pageId, evidenceHash: page.evidenceHash };
  await mark('prepare-page');
  let prepared = await mail.prepare(identity);
  if (prepared?.local === 'blank-body') {
    if (page.kind !== 'body' || page.externalUntrustedContent.trim() || prepared.proposed?.length !== 0
        || ['actions', 'memories', 'deliverables', 'invoices'].some(key =>
          !Array.isArray(prepared.review?.[key]) || prepared.review[key].length)) uncertain();
  } else {
    await mark('review-inference');
    const raw = await mail.infer(prepared);
    await mark('review-validation');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) uncertain();
    prepared = await mail.prepare({ ...identity, raw });
  }
  const { review, proposed } = prepared;
  if (review?.pageId !== page.pageId || !Array.isArray(proposed)) uncertain();
  for (const index of proposed) {
    const item = review.actions[index];
    await mark('task-proposal');
    const id = await propose(mail, page, item);
    if (id) {
      item.personalTaskId = id;
      stats.proposals++;
    } else {
      review.unresolved.push('Possible previous proposal. Reconcile the source before adding another task.');
    }
  }
  await mark('record-review');
  const receipt = await mail.gmail('evidence', { action: 'record', review });
  if (receipt?.saved !== true || receipt.pageId !== page.pageId) uncertain();
  stats.reviewed++;
  return true;
}

export async function runTriage(mail, checkpoint = () => {}) {
  const stats = { rules: 0, classified: 0, cards: 0, reviewed: 0, proposals: 0, pending: 0 };
  const mark = phase => checkpoint(phase, stats);
  await triageOne(mail, 'recent', stats, mark);
  for (let i = 0; i < 2; i++) if (!await reviewOne(mail, stats, mark)) break;
  for (let i = 0; i < 3; i++) if (!await triageOne(mail, 'oldest', stats, mark)) break;
  return stats;
}
