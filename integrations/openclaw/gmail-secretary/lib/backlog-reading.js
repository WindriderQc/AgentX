import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

// Actions hide in long mail. The message the triage selected must be read to
// its last page before a category is applied; this file remembers how far.
export function readingStateFile(config) {
  return config.readingStateFile || path.join(path.dirname(config.triageStateFile), "gmail-triage-reading.json");
}

export async function readReading(config) {
  try {
    const value = JSON.parse(await readFile(readingStateFile(config), "utf8"));
    return value && typeof value.threadId === "string" ? value : null;
  } catch {
    return null;
  }
}

export async function writeReading(config, value) {
  const file = readingStateFile(config);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

// Date.parse treats a calendar day as midnight UTC, and an unzoned time as
// server local time. Neither is an instant supplied by the message.
export function zonedInstant(value) {
  if (typeof value !== "string" || !/\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)(?:\s*\([^()]*\))?\s*$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function messageTime(message) {
  const stamp = message.internalDate;
  const millis = typeof stamp === "string" && /^\d{1,15}$/.test(stamp) ? Number(stamp) : stamp;
  if (Number.isSafeInteger(millis) && millis > 0 && millis <= 253402300799999) return new Date(millis).toISOString();
  return zonedInstant(message.date);
}

export function readingFrom(message) {
  const totalChars = Number.isInteger(message?.totalChars) ? message.totalChars : null;
  const readTo = Number.isInteger(message?.nextOffset) ? message.nextOffset : totalChars;
  return { threadId: message.threadId, messageId: message.id, sourceHash: message.sourceHash,
    occurredAt: messageTime(message), totalChars, readTo, complete: message.bodyTruncated === false };
}

export async function assertFullyRead(config, threadId, messageId) {
  const reading = await readReading(config);
  if (!reading || reading.threadId !== threadId || messageId && reading.messageId !== messageId) {
    throw new Error("Read the selected message with gmail_secretary_backlog_next or gmail_secretary_read before classifying it");
  }
  if (reading.complete && typeof reading.sourceHash === "string" && /^[a-f0-9]{64}$/.test(reading.sourceHash)) return reading;
  if (reading.complete) throw new Error("The selected message has no pinned source hash; read it again before classifying");
  throw new Error(`Message not fully read: call gmail_secretary_backlog_next with continue {"id":"${reading.messageId}","sourceHash":"${reading.sourceHash}","offset":${reading.readTo}} until bodyTruncated is false, then classify.`);
}

export async function readSelectedMessage(config, params, readPage) {
  if ((params.offset || 0) > 0) return continueReading(config, params, readPage);
  const page = await readPage(params);
  if (page?.id && page.id !== params.id || typeof page?.threadId !== "string" || !page.threadId
      || !/^[a-f0-9]{64}$/.test(page?.sourceHash || "") || typeof page?.body !== "string"
      || typeof page?.bodyTruncated !== "boolean" || !Number.isSafeInteger(page?.totalChars) || page.totalChars < 0
      || page.bodyTruncated && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= 0)) {
    throw new Error("The selected source did not confirm its message, body and reading bounds; saved progress retained");
  }
  await writeReading(config, readingFrom({ ...page, id: params.id }));
  return page;
}

export async function continueReading(config, params, readPage) {
  const reading = await readReading(config);
  if (!reading || reading.messageId !== params.id || reading.sourceHash !== params.sourceHash) {
    throw new Error("continue must name the message the triage selected, with its sourceHash");
  }
  if (params.offset !== reading.readTo) throw new Error(`continue from offset ${reading.readTo}; pages cannot be skipped`);
  const page = await readPage({ id: params.id, offset: params.offset, sourceHash: params.sourceHash });
  if (page?.sourceHash !== reading.sourceHash || page?.threadId !== reading.threadId || page?.offset !== params.offset
      || typeof page?.body !== "string" || typeof page?.bodyTruncated !== "boolean"
      || page.bodyTruncated && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= params.offset)
      || reading.totalChars !== null && page?.totalChars !== reading.totalChars) {
    throw new Error("Reading continuation did not confirm the selected source/page; saved progress retained");
  }
  const next = readingFrom({ ...page, threadId: reading.threadId, id: reading.messageId });
  if (reading.occurredAt) next.occurredAt = reading.occurredAt;
  await writeReading(config, next);
  return page;
}
