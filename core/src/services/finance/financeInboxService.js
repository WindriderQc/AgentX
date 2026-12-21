'use strict';

// Finance inbox: statements dropped in FINANCE_INBOX_PATH are ingested one at a
// time. A reconciled or already-known document moves to
// FINANCE_ARCHIVE_PATH/<year>/, a document that does not reconcile moves to
// FINANCE_REVIEW_PATH, and a refused inference (busy host) leaves the file in
// place for the next scan. Off unless both paths are absolute.

const fs = require('fs/promises');
const path = require('path');
const { ingestDocument, setArchivePath } = require('./financeIngestionService');

const DEFAULT_POLL_MS = 15 * 60 * 1000;
const RETRYABLE_STATUSES = new Set([409, 429, 499, 503]);

function config(env = process.env) {
  const inbox = String(env.FINANCE_INBOX_PATH || '').trim();
  const archive = String(env.FINANCE_ARCHIVE_PATH || '').trim();
  const review = String(env.FINANCE_REVIEW_PATH || '').trim() || (inbox ? path.join(inbox, 'a-verifier') : '');
  const pollMs = Number.parseInt(env.FINANCE_INBOX_POLL_MS, 10);
  return {
    enabled: path.isAbsolute(inbox) && path.isAbsolute(archive) && path.isAbsolute(review),
    scheduleEnabled: !/^(false|off|no|0)$/i.test(String(env.FINANCE_INBOX_SCHEDULE_ENABLED ?? '').trim()),
    inbox, archive, review,
    pollMs: Number.isFinite(pollMs) && pollMs >= 60000 ? pollMs : DEFAULT_POLL_MS
  };
}

async function moveInto(dir, filePath) {
  await fs.mkdir(dir, { recursive: true });
  const parsed = path.parse(filePath);
  let target = path.join(dir, parsed.base);
  for (let n = 2; await fs.access(target).then(() => true, () => false); n += 1) {
    target = path.join(dir, `${parsed.name}-${n}${parsed.ext}`);
  }
  try {
    await fs.rename(filePath, target);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fs.copyFile(filePath, target);
    await fs.unlink(filePath);
  }
  return target;
}

function createFinanceInbox({ env = process.env, ingest = ingestDocument, logger = console,
  refreshAlerts = () => require('./financeAlerts').refresh() } = {}) {
  const settings = config(env);
  const state = { pending: null, lifecycle: 'idle', lastScanAt: null, lastResults: [], timer: null };

  async function processFile(filePath, ledger = 'perso') {
    const archiveRoot = ledger === 'corp' ? path.join(settings.archive, 'corp') : settings.archive;
    const reviewRoot = ledger === 'corp' ? path.join(settings.review, 'corp') : settings.review;
    try {
      const result = await ingest(filePath, { ledger });
      if (result.outcome === 'needs_review') {
        return { ...result, ledger, movedTo: await moveInto(reviewRoot, filePath) };
      }
      const year = (result.statementKey || '').split('|')[3]?.slice(0, 4) || String(new Date().getFullYear());
      const movedTo = await moveInto(path.join(archiveRoot, year), filePath);
      // A known hash is archived too. Keep its provenance reachable even when
      // the first ingestion happened outside the inbox or its old copy moved.
      if (['reconciled', 'duplicate'].includes(result.outcome)) await setArchivePath(result.statementId, movedTo);
      return { ...result, ledger, movedTo };
    } catch (error) {
      const retryLater = RETRYABLE_STATUSES.has(error.status);
      logger.warn?.(`Finance inbox: ${path.basename(filePath)} ${retryLater ? 'deferred' : 'failed'} (${error.code || error.message})`);
      if (retryLater) return { outcome: 'deferred', fileName: path.basename(filePath), code: error.code || null };
      return {
        outcome: 'failed', fileName: path.basename(filePath), code: error.code || null, error: error.message,
        movedTo: await moveInto(reviewRoot, filePath).catch(() => null)
      };
    }
  }

  async function pdfs(dir, ledger) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // A personal-only inbox has no corporate directory. A missing inbox
      // mount or an unreadable directory is never evidence of an empty scan.
      if (ledger === 'corp' && error.code === 'ENOENT') return [];
      throw error;
    }
    return entries.filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
      .map((entry) => ({ filePath: path.join(dir, entry.name), ledger })).sort((a, b) => a.filePath.localeCompare(b.filePath));
  }

  async function scanFiles() {
    const files = [...await pdfs(settings.inbox, 'perso'), ...await pdfs(path.join(settings.inbox, 'corp'), 'corp')];
    const results = [];
    for (const { filePath, ledger } of files) {
      const result = await processFile(filePath, ledger);
      results.push(result);
      if (result.outcome === 'deferred') break;
    }
    if (results.some((result) => ['reconciled', 'needs_review'].includes(result.outcome))) {
      await refreshAlerts().catch((error) => logger.warn?.(`Finance alerts refresh failed: ${error.message}`));
    }
    return results;
  }

  async function scanOnce() {
    if (!settings.enabled) {
      throw Object.assign(new Error('Finance inbox is not configured'), { code: 'FINANCE_INBOX_DISABLED', status: 409 });
    }
    if (state.lifecycle === 'stopped') return { started: false, reason: 'stopped' };
    if (state.pending) return { started: false, reason: 'scan_in_progress' };
    // Manual and scheduled scans own the entire admission, including opening
    // and releasing Finance's durable reader, even after the HTTP 202 reply.
    state.pending = require('./financeAccess').withAccess(scanFiles);
    try {
      const results = await state.pending;
      state.lastScanAt = new Date().toISOString();
      state.lastResults = results;
      return { started: true, results };
    } finally {
      state.pending = null;
    }
  }

  // An external clock replaces only the interval. Core still owns leadership,
  // admission, draining and the decision that this particular scan completed.
  async function scanForOperations(requestId) {
    if (settings.scheduleEnabled || state.lifecycle !== 'active') return null;
    const scan = await scanOnce();
    if (!scan.started) return null;
    const receipt = { requestId, started: true, completedAt: state.lastScanAt };
    // scanFiles stops at the first deferral. Admission has been released,
    // so a later occurrence can check again without replaying this request.
    const deferred = scan.results.at(-1)?.outcome === 'deferred';
    const settled = deferred ? scan.results.slice(0, -1) : scan.results;
    if (!settled.every(({ outcome }) => ['reconciled', 'duplicate', 'needs_review'].includes(outcome))) {
      throw new Error('Finance inbox scan incomplete');
    }
    return deferred ? { ...receipt, deferred: true } : receipt;
  }

  function start() {
    if (!settings.enabled || state.lifecycle === 'active' || (state.lifecycle === 'stopped' && state.pending)) return false;
    state.lifecycle = 'active';
    if (!settings.scheduleEnabled) return true;
    const timer = setInterval(() => {
      // A queued callback from a cleared timer cannot start work, even if
      // this process has since regained the singleton lease.
      if (state.timer !== timer) return;
      scanOnce().catch((error) => logger.warn?.(`Finance inbox scan failed: ${error.message}`));
    }, settings.pollMs);
    state.timer = timer;
    timer.unref?.();
    return true;
  }

  async function stop() {
    state.lifecycle = 'stopped';
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    await state.pending;
  }

  function status() {
    return {
      enabled: settings.enabled, pollMs: settings.pollMs, scheduled: Boolean(state.timer),
      running: Boolean(state.pending), lastScanAt: state.lastScanAt, lastResults: state.lastResults
    };
  }

  return { scanOnce, scanForOperations, start, stop, status, settings };
}

let shared = null;
function financeInbox() {
  shared = shared || createFinanceInbox();
  return shared;
}

module.exports = { createFinanceInbox, financeInbox, config };
