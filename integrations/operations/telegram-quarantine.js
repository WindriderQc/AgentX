'use strict';

// Private, durable send intents. A process killed anywhere between reserve()
// and complete() leaves the message held for operator review on the next run.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const kinds = new Set(['alert', 'resolution']);
const reasons = new Set(['manual', 'pending', 'unconfirmed', 'acknowledged']);
const MAX_ENTRIES = 1_000_000;

function validateFile(file) {
  if (process.platform !== 'linux') throw new Error('Telegram quarantine requires Linux and flock');
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new Error('Telegram quarantine requires an absolute path');
  }
  const dir = fs.lstatSync(path.dirname(file));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) {
    throw new Error('Unsafe Telegram quarantine directory');
  }
}

// Use the same durability boundary for the delivery ledger and the quarantine.
// A successful rename alone does not establish that the directory entry is durable.
function writePrivateJson(file, value, create = false) {
  const parent = path.dirname(file);
  const tmp = path.join(parent, '.' + path.basename(file) + '.' + randomUUID());
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (create) fs.linkSync(tmp, file); // Never replace an existing quarantine on initialization.
    else fs.renameSync(tmp, file);
    if (process.platform === 'linux') {
      const dir = fs.openSync(parent, 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id);
}

function key(kind, id, count = null) {
  if (!kinds.has(kind) || !validId(id)) throw new Error('Invalid Telegram quarantine identity');
  if (count != null && (!Number.isSafeInteger(count) || count < 0)) throw new Error('Invalid notification counter');
  return JSON.stringify([kind, id, count]);
}

function readEntries(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) {
    throw new Error('Telegram quarantine must be a private owner-only file');
  }
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Unreadable Telegram quarantine');
  }
  if (value?.version !== 1 || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES
      || (value.invocationId != null && !/^[a-f0-9]{32}$/.test(value.invocationId))) {
    throw new Error('Invalid Telegram quarantine');
  }
  const entries = new Map();
  for (const row of value.entries) {
    const id = key(row?.kind, row?.alertId, row?.notificationCount);
    if (entries.has(id) || !reasons.has(row.reason) || typeof row.at !== 'string'
        || !Number.isFinite(Date.parse(row.at))
        || (row.reason === 'acknowledged' && (!Number.isSafeInteger(row.messageId) || row.messageId <= 0))) {
      throw new Error('Invalid Telegram quarantine entry');
    }
    entries.set(id, row);
  }
  return entries;
}

function openLedger(file, writable) {
  const entries = readEntries(file);
  // Only Core advancing its notification counter can establish a new
  // occurrence. Missing counters and manually seeded IDs stay held.
  const latest = new Map();
  function index() {
    latest.clear();
    for (const row of entries.values()) {
      const group = key(row.kind, row.alertId);
      latest.set(group, Math.max(latest.get(group) ?? -1, row.notificationCount ?? Infinity));
    }
  }
  index();
  function held(kind, id, count) {
    const limit = latest.get(key(kind, id));
    return limit != null && (!Number.isSafeInteger(count) || count <= limit);
  }
  function save(invocationId = null) {
    index();
    if (!writable) throw new Error('Read-only Telegram quarantine');
    writePrivateJson(file, { version: 1, invocationId, entries: [...entries.values()] });
  }
  return {
    get size() { return entries.size; },
    held,
    reserve(kind, alertId, notificationCount) {
      const id = key(kind, alertId, notificationCount);
      if (held(kind, alertId, notificationCount) || entries.size >= MAX_ENTRIES) {
        throw new Error('Cannot reserve Telegram message');
      }
      const row = { kind, alertId, notificationCount, at: new Date().toISOString(), reason: 'pending' };
      entries.set(id, row);
      save();
      return {
        unconfirmed() { row.reason = 'unconfirmed'; save(); },
        acknowledged(messageId) { row.reason = 'acknowledged'; row.messageId = messageId; save(); },
        complete() { entries.delete(id); save(); },
      };
    },
    finish() {
      const invocation = process.env.INVOCATION_ID ?? null;
      if (invocation != null && !/^[a-f0-9]{32}$/.test(invocation)) throw new Error('Invalid invocation identity');
      save(invocation);
    },
  };
}

async function withQuarantine(file, writable, action) {
  validateFile(file);
  if (!writable) return action(openLedger(file, false));
  // Linux flock(1) locks the inherited open file description. The parent
  // retains it across all awaits and renames. Even SIGKILL releases the lock.
  const fd = fs.openSync(file + '.lock', fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const result = spawnSync('/usr/bin/flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status !== 0) throw new Error('Cannot lock Telegram quarantine');
    return await action(openLedger(file, true));
  } finally {
    fs.closeSync(fd);
  }
}

// Local bootstrap only. No Core, bot configuration, or worker access.
function initialize(file, holdAlertId) {
  validateFile(file);
  const entries = [];
  if (holdAlertId !== undefined) {
    if (!/^[0-9a-f]{24}$/.test(holdAlertId)) throw new Error('Expected a full Core alert ID');
    entries.push({ kind: 'alert', alertId: holdAlertId, at: new Date().toISOString(), reason: 'manual' });
  }
  writePrivateJson(file, { version: 1, entries }, true);
}

if (require.main === module) {
  const [cmd, file, flag, id] = process.argv.slice(2);
  try {
    if (cmd !== 'init' || !(process.argv.length === 4 || (process.argv.length === 6 && flag === '--hold-alert'))) {
      throw new Error('Usage: node telegram-quarantine.js init /absolute/path.json [--hold-alert OBJECT_ID]');
    }
    initialize(file, id);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { initialize, withQuarantine, writePrivateJson };
