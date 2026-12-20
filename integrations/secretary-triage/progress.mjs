// One sidecar per operation. Keep the original intent intact for legacy
// recovery. Neither a timestamp nor a checkpoint alone releases a worker.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { privateJson } from '../openclaw/gmail-secretary/lib/private-state.js';

const validation = new Set(['rules-check', 'classification-validation', 'review-validation']);
const models = new Set(['classification-inference', 'review-inference']);
const writes = new Set(['recent-selection', 'oldest-selection', 'continue-reading', 'email-card',
  'apply-labels', 'issue-page', 'task-proposal', 'record-review']);

// A journal retry creates a cursor before its first attempt. A rules refusal
// at the start of the pass requires an empty, unchanged directory throughout.
async function outboxSnapshot(dir) {
  try {
    const s = await lstat(dir, { bigint: true });
    if (!s.isDirectory()) return null;
    // A completed retry may leave its cursor behind. Any other entry,
    // including a temporary file, can still represent work in flight.
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.some(item => item.name !== 'cursor.json' || !item.isFile())) return null;
    return [s.dev, s.ino, s.ctimeNs, s.mtimeNs].join('/');
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
}

export function progress(dir, { kind, requestId, startedAt }) {
  const file = path.join(dir, requestId + '.progress');
  const outbox = path.join(dir, '../gmail-journal-outbox');
  let current, before;
  async function mark(phase, stats) {
    current = null; // A failed checkpoint must never certify the previous phase.
    if (phase === 'recent-selection' || phase === 'oldest-selection') before = await outboxSnapshot(outbox);
    const pendingModel = models.has(phase);
    const pendingWrite = writes.has(phase) || stats.pending !== 0;
    const entry = { kind, requestId, startedAt, phase, pendingWrite, pendingModel,
      state: 'running', stats: { ...stats }, at: new Date().toISOString() };
    await privateJson(file, entry);
    current = entry;
  }
  async function failed() {
    if (!current) return null;
    const { phase, pendingModel } = current;
    let { pendingWrite } = current;
    let proven = validation.has(phase) && !pendingWrite && !pendingModel;
    if (proven) {
      const after = await outboxSnapshot(outbox);
      pendingWrite = after === null || (phase === 'rules-check' && after !== before);
      proven = !pendingWrite;
    }
    const state = proven ? 'failed' : 'unknown';
    await privateJson(file, { ...current, state, pendingWrite, at: new Date().toISOString() });
    return proven ? { kind, requestId, verified: false, state, phase, pendingWrite, pendingModel } : null;
  }
  async function complete(stats) {
    if (!current) return;
    await privateJson(file, { ...current, phase: 'pass-finished', state: 'settled',
      pendingWrite: stats.pending !== 0, pendingModel: false, stats, at: new Date().toISOString() });
  }
  return { mark, failed, complete };
}
