/**
 * Network Agent Service — DB logic for agent-fed LAN scanning.
 *
 * The data container can't ARP-discover the real LAN (Docker Desktop / WSL2
 * net), so a native Data collector runs `nmap` where it can see the network and
 * POSTs results here. This module holds the shared device upsert (reused by
 * both the in-container fallback scan AND the agent-ingest path), the on-demand
 * scan-request queue, and the scanner heartbeat registry.
 *
 * Collections (owned by data):
 *   network_devices        — the merged device store (see networkController)
 *   network_scan_requests  — queued on-demand scan jobs the agent polls
 *   network_scanners       — registered scanner agents + last-seen heartbeat
 */
const { ObjectId } = require('mongodb');
const { applyScanResults } = require('./networkIngest');
const activityEvents = require('./activityEvents');

const { ACTIVE_WINDOW_MS, describeScanner, SILENT_AFTER_MS } = require('./networkCoverage');
// A pending request is served to agents for this long after it is enqueued.
const REQUEST_TTL_MS = 120_000;        // 2 minutes
const MAX_PENDING_PER_POLL = 5;        // cap requests handed to one agent at once

const REQUESTS = 'network_scan_requests';
const SCANNERS = 'network_scanners';

/** Upsert a scanner heartbeat. Called on every agent poll and every result post. */
async function registerScanner(db, info = {}) {
  const scannerId = String(info.scannerId || '').trim();
  if (!scannerId) return null;
  const now = new Date();

  const set = { scannerId, lastSeen: now };
  if (info.hostname !== undefined) set.hostname = String(info.hostname || '');
  if (info.ip !== undefined) set.ip = String(info.ip || '');
  if (info.platform !== undefined) set.platform = String(info.platform || '');
  if (info.agentVersion !== undefined) set.agentVersion = String(info.agentVersion || '');
  if (info.cidr !== undefined) set.cidr = String(info.cidr || '');
  if (info.capabilities !== undefined) set.capabilities = info.capabilities;
  if (info.lastScanAt) set.lastScanAt = new Date(info.lastScanAt);

  let result;
  try {
    result = await db.collection(SCANNERS).updateOne(
      { scannerId, retiredAt: null },
      { $set: set, $setOnInsert: { firstSeen: now } },
      { upsert: true }
    );
  } catch (error) {
    // The unique scannerId index also guards a poll racing retirement.
    if (error.code === 11000 && await isRetired(db, scannerId)) return null;
    throw error;
  }
  await activityEvents.collectorSeen(db, 'network', scannerId, {
    inserted: (result?.upsertedCount || 0) > 0, hostname: set.hostname
  });
  return scannerId;
}

async function isRetired(db, ...ids) {
  const scannerIds = ids.map(id => String(id || '').trim()).filter(Boolean);
  return !!await db.collection(SCANNERS).findOne({
    scannerId: { $in: scannerIds }, retiredAt: { $ne: null }
  }, { projection: { _id: 1 } });
}

// Operator-only. Never infer retirement from a missed poll or a stale scan.
async function retireScanner(db, scannerId, now = new Date()) {
  if (typeof scannerId !== 'string' || !scannerId.trim()) throw new Error('Scanner id required');
  const registry = db.collection(SCANNERS);
  const result = await registry.updateOne({
    scannerId, retiredAt: null, lastSeen: { $lt: new Date(now.getTime() - SILENT_AFTER_MS) }
  }, { $set: { retiredAt: now } });
  if (result.modifiedCount) return 'retired';
  if (await isRetired(db, scannerId)) return 'already retired';
  throw new Error('Unknown scanner or last heartbeat not older than five minutes');
}

/** List all registered scanners with a derived `active` flag. */
async function listScanners(db) {
  const docs = await db.collection(SCANNERS).find({}).sort({ lastSeen: -1 }).toArray();
  const now = Date.now();
  return docs.map(d => describeScanner(d, now));
}

/** True when at least one scanner heartbeat is within ACTIVE_WINDOW_MS. */
async function hasActiveScanner(db) {
  const cutoff = new Date(Date.now() - ACTIVE_WINDOW_MS);
  const doc = await db.collection(SCANNERS).findOne({ retiredAt: null, lastSeen: { $gt: cutoff, $lte: new Date() } });
  return !!doc;
}

/** Enqueue an on-demand scan request for agents to pick up. Returns the job. */
async function enqueueScanRequest(db, { target, source = 'ui' } = {}) {
  const now = new Date();
  const doc = {
    target,
    status: 'pending',
    source,
    requestedAt: now,
    completedBy: [],
    results: []
  };
  const { insertedId } = await db.collection(REQUESTS).insertOne(doc);
  return { jobId: insertedId.toString(), ...doc, _id: insertedId };
}

/**
 * Pending, still-fresh requests this scanner has not yet completed. No `status`
 * filter — so every active vantage services a request once (two vantage points),
 * while `status` flips to 'done' on first post purely as a UI signal.
 */
async function getPendingRequestsForScanner(db, scannerId) {
  const cutoff = new Date(Date.now() - REQUEST_TTL_MS);
  const docs = await db.collection(REQUESTS)
    .find({ requestedAt: { $gt: cutoff }, completedBy: { $ne: scannerId } })
    .sort({ requestedAt: -1 })
    .limit(MAX_PENDING_PER_POLL)
    .toArray();
  return docs.map(d => ({ requestId: d._id.toString(), target: d.target, requestedAt: d.requestedAt, source: d.source }));
}

/** Record a scanner's completion of a request (complete-on-post). */
async function completeScanRequest(db, requestId, scannerId, summary = {}) {
  let _id;
  try { _id = new ObjectId(requestId); } catch { return null; }
  const now = new Date();
  await db.collection(REQUESTS).updateOne(
    { _id },
    {
      $set: { status: 'done', lastCompletedAt: now },
      $addToSet: { completedBy: scannerId },
      $push: { results: { scannerId, ...summary, at: now } },
      $min: { firstCompletedAt: now }
    }
  );
  return true;
}

/** Fetch one scan request (for UI job-status polling). */
async function getScanRequest(db, id) {
  let _id;
  try { _id = new ObjectId(id); } catch { return null; }
  const doc = await db.collection(REQUESTS).findOne({ _id });
  if (!doc) return null;
  return {
    jobId: doc._id.toString(),
    target: doc.target,
    status: doc.status,
    source: doc.source,
    requestedAt: doc.requestedAt,
    completedBy: doc.completedBy || [],
    results: doc.results || [],
    done: doc.status === 'done'
  };
}

module.exports = {
  ACTIVE_WINDOW_MS,
  REQUEST_TTL_MS,
  applyScanResults,
  registerScanner,
  isRetired,
  retireScanner,
  listScanners,
  hasActiveScanner,
  enqueueScanRequest,
  getPendingRequestsForScanner,
  completeScanRequest,
  getScanRequest
};
