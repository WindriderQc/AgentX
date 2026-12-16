'use strict';

const MailJournalEntry = require('../../models/MailJournalEntry');
const { sealText } = require('./identifierVault');

// The mail journal holds dated digests of the owner's mail so they stay out of
// memory notes. Entries expire after MAIL_JOURNAL_RETENTION_DAYS (default 365,
// 0 keeps them); recording the same thread/message again replaces its entry.
const DEFAULT_RETENTION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, code: 'MAIL_JOURNAL_INVALID' });
const COMMON = ['action', 'operation', 'threadId', 'messageId'];
const RECORD = new Set([...COMMON, 'occurredAt', 'subject', 'counterpart', 'summary', 'tags', 'sourceRef',
  'source', 'sensitivity', 'preserveExisting']);
const SEARCH = new Set([...COMMON, 'entryId', 'query', 'since', 'until', 'limit', 'offset']);

function checkFields(input, action, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw error('Expected a journal request');
  if (['action', 'operation'].some(key => Object.hasOwn(input, key) && input[key] !== action)) throw error('Conflicting journal action');
  if (Object.keys(input).some(key => !allowed.has(key))) throw error('Unexpected field for journal ' + action);
}

function retentionDays(env = process.env) {
  const raw = env.MAIL_JOURNAL_RETENTION_DAYS;
  if (raw === undefined || raw === '') return DEFAULT_RETENTION_DAYS;
  const value = Number(raw);
  if (value === 0) return 0;
  // A typo must not silently keep mail forever: anything else falls back.
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_RETENTION_DAYS;
}

function text(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw error(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw error(`${field} must be text of at most ${max} characters`);
  const trimmed = value.trim();
  if (required && !trimmed) throw error(`${field} is required`);
  return trimmed;
}

function identifier(value, field, { required = false } = {}) {
  const id = text(value, field, 200, { required });
  if (/[\u0000-\u001f]/.test(id)) throw error(`${field} cannot contain control characters`);
  return id;
}

function dateOf(value, field) {
  const date = value instanceof Date ? value : new Date(value);
  if (!value || !Number.isFinite(date.getTime())) throw error(`${field} must be an ISO date`);
  return date;
}

function project(row) {
  return { id: String(row._id), threadId: row.threadId, messageId: row.messageId || null,
    occurredAt: row.occurredAt, subject: row.subject, counterpart: row.counterpart, summary: row.summary,
    tags: row.tags || [], sourceRef: row.sourceRef || null, source: row.source,
    createdAt: row.createdAt, updatedAt: row.updatedAt, expiresAt: row.expiresAt || null };
}

async function record(input = {}, { now = new Date(), days = retentionDays() } = {}) {
  checkFields(input, 'record', RECORD);
  if (input.preserveExisting !== undefined && typeof input.preserveExisting !== 'boolean') throw error('preserveExisting must be boolean');
  const preserve = input.preserveExisting === true;
  const threadId = identifier(input.threadId, 'threadId', { required: true });
  const messageId = identifier(input.messageId, 'messageId');
  const occurredAt = dateOf(input.occurredAt, 'occurredAt');
  if (occurredAt.getTime() > now.getTime() + DAY_MS) throw error('occurredAt cannot be in the future');
  const tags = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(tags) || tags.length > 12 || tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 40)) {
    throw error('tags must be at most 12 short labels');
  }
  const values = {
    threadId, messageId, occurredAt,
    subject: text(input.subject, 'subject', 300),
    counterpart: text(input.counterpart, 'counterpart', 200),
    summary: text(input.summary, 'summary', 4000, { required: true }),
    tags: [...new Set(tags.map(tag => tag.trim().toLowerCase()))],
    sourceRef: text(input.sourceRef, 'sourceRef', 500),
    source: /^[a-z0-9-]{1,40}$/.test(input.source || '') ? input.source : 'secretary',
    sensitivity: input.sensitivity === 'highly_private' ? 'highly_private' : 'private',
    // Retention counts from when the mail happened, not from when it was filed.
    expiresAt: days ? new Date(occurredAt.getTime() + days * DAY_MS) : null
  };
  if (values.expiresAt && values.expiresAt <= now) {
    return { ok: true, authority: 'agentx.core', recorded: false, reason: 'older than the journal retention' };
  }
  values.summary = (await sealText(values.summary, { seenIn: 'mail-journal' })).text;
  values.subject = (await sealText(values.subject, { seenIn: 'mail-journal' })).text;
  const key = `${threadId}\n${messageId}`;
  // A conditional delivery may replace a logically expired digest even while
  // Mongo's TTL monitor still holds its unique key. A live digest must win.
  const filter = { key, scope: 'owner', ...(preserve ? { expiresAt: { $lte: now } } : {}) };
  const write = upsert => MailJournalEntry.findOneAndUpdate(filter, { $set: values },
    { returnDocument: 'after', upsert, runValidators: true, includeResultMetadata: true });
  let result;
  try {
    result = await write(true);
  } catch (failure) {
    if (failure.code !== 11000) throw failure;
    if (preserve) {
      const existing = await MailJournalEntry.findOne({ key, scope: 'owner', ...liveAt(now) }).lean();
      if (!existing) throw failure; // Never acknowledge a delivery without a readable digest.
      return { ok: true, authority: 'agentx.core', recorded: false, created: false,
        reason: 'already journaled', entry: project(existing) };
    }
    result = await write(false);
    if (!result.value) throw failure;
  }
  const created = Boolean(result.lastErrorObject?.upserted);
  return { ok: true, authority: 'agentx.core', recorded: true, created, entry: project(result.value) };
}

const liveAt = now => ({ $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] });
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function search(input = {}, { now = new Date() } = {}) {
  checkFields(input, 'search', SEARCH);
  // TTL deletion is asynchronous. Apply the same owner and expiry rules as
  // recall links to the records and the count, even when opening a known id.
  const filter = { scope: 'owner', $and: [liveAt(now)] };
  if (Object.hasOwn(input, 'entryId')) {
    if (typeof input.entryId !== 'string' || !/^[a-f0-9]{24}$/i.test(input.entryId)) throw error('entryId must be 24 hexadecimal characters');
    filter._id = input.entryId;
  }
  const query = text(input.query, 'query', 500);
  if (query) {
    const pattern = { $regex: escapeRegex(query), $options: 'i' };
    filter.$and.push({ $or: [{ summary: pattern }, { subject: pattern }, { counterpart: pattern }, { tags: query.toLowerCase() }] });
  }
  if (input.threadId !== undefined) filter.threadId = identifier(input.threadId, 'threadId', { required: true });
  if (input.messageId !== undefined) filter.messageId = identifier(input.messageId, 'messageId', { required: true });
  if (input.since !== undefined || input.until !== undefined) {
    filter.occurredAt = {};
    if (input.since !== undefined) filter.occurredAt.$gte = dateOf(input.since, 'since');
    if (input.until !== undefined) filter.occurredAt.$lte = dateOf(input.until, 'until');
  }
  const { limit: requested = 10, offset = 0 } = input;
  if (!Number.isSafeInteger(requested) || requested < 1) throw error('limit must be a positive safe integer');
  const limit = Math.min(50, requested);
  if (!Number.isSafeInteger(offset) || offset < 0) throw error('offset must be a nonnegative safe integer');
  const [rows, total] = await Promise.all([
    MailJournalEntry.find(filter).sort({ occurredAt: -1, _id: -1 }).skip(offset).limit(limit).lean(),
    MailJournalEntry.countDocuments(filter)
  ]);
  return { ok: true, authority: 'agentx.core', entries: rows.map(project), total, truncated: offset + rows.length < total,
    pagination: { limit, offset, returned: rows.length, hasMore: offset + rows.length < total,
      nextOffset: offset + rows.length < total ? offset + rows.length : null, consistency: 'live', order: ['occurredAt:desc', '_id:desc'] } };
}

async function operate(input = {}) {
  const action = input?.action || input?.operation;
  if (action === 'record') return { ...await record(input), action };
  if (action === 'search') return { ...await search(input), action };
  throw error('Choose record or search');
}

module.exports = { DEFAULT_RETENTION_DAYS, retentionDays, record, search, operate };
