'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

const ACTIVE = Object.freeze(['queued', 'running', 'hashing', 'finalizing']);
const ADMISSION_WINDOW = 60_000;
const INDEX = 'one_pending_scan_admission';

function rootKey(root) {
  const value = String(root || '').replaceAll('\\', '/');
  const key = path.posix.normalize(value).replace(/\/+$/, '');
  return /^[a-z]:/i.test(key) ? key.toLowerCase() : key;
}

function overlaps(left, right) {
  const a = rootKey(left);
  const b = rootKey(right);
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

async function findOverlappingScan(db, roots = []) {
  const active = await db.collection('nas_scans').find({ status: { $in: ACTIVE } }).toArray();
  return active.find(doc => {
    const existing = doc.config?.roots || doc.roots;
    return Array.isArray(existing) && existing.some(root => roots.some(wanted => overlaps(root, wanted)));
  }) || null;
}

// Serialize only the check and publication, not the scans themselves. The
// unique partial index makes admission atomic across processes on standalone
// MongoDB. A stale contender cannot publish after its own row is reclaimed.
async function enter(scans, id) {
  await scans.createIndex({ status: 1 }, {
    unique: true, name: INDEX, partialFilterExpression: { status: 'admitting' }
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await scans.insertOne({ _id: id, status: 'admitting', requested_at: new Date() });
      return;
    } catch (error) {
      if (error.code !== 11000 || !error.message.includes(INDEX)) throw error;
      if (attempt === 0) {
        await scans.deleteOne({ status: 'admitting', requested_at: { $lt: new Date(Date.now() - ADMISSION_WINDOW) } });
      }
      await delay(Math.min(100, (attempt + 1) * 5));
    }
  }
  throw new Error('Storage scan admission is busy. Retry shortly.');
}

async function reserveScan(db, doc) {
  const scans = db.collection('nas_scans');
  const { _id, ...fields } = doc;
  const pending = { _id, status: 'admitting' };
  await enter(scans, _id);
  let published = false;
  try {
    const conflict = await findOverlappingScan(db, doc.config.roots);
    if (conflict) return conflict;
    const result = await scans.updateOne(pending, { $set: fields });
    if (result.matchedCount !== 1) throw new Error('Storage scan admission was superseded');
    published = true;
    return null;
  } finally {
    // A lost publish response must never remove the newly active scan.
    if (!published) await scans.deleteOne(pending);
  }
}

function reserveLocalScan(db, roots, id) {
  return reserveScan(db, { _id: id, status: 'running', started_at: new Date(), config: { roots } });
}

module.exports = { ACTIVE, findOverlappingScan, reserveScan, reserveLocalScan };
