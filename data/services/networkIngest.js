'use strict';

const { prepareScan, planChanges } = require('./networkReconciliation');
const activityEvents = require('./activityEvents');
const activityLog = require('./activityLog');

const writes = new WeakMap();

// A standalone Mongo installation has no cross-collection transactions.
// Save transitions atomically with each device. Retry pending writes before
// accepting the next scan. The immutable event ID makes recovery idempotent.
async function flushHistory(db, rows) {
  const history = db.collection('network_device_history');
  const devices = db.collection('network_devices');
  for (const row of rows) {
    const pending = row.pendingNetworkEvents;
    if (!pending?.length) continue;
    for (const event of pending) {
      const { _id, type, at, deviceId, ...meta } = event;
      const saved = await history.updateOne({ _id }, { $setOnInsert: event }, { upsert: true });
      if (saved.upsertedCount) {
        await activityLog.record(db, {
          type, at, message: type.slice(8).replace(/_/g, ' ') + ' — ' + event.ip,
          severity: type === 'network.device_identity_conflict' ? 'warning' : 'info',
          meta: { ...meta, deviceId: String(deviceId) }
        });
      }
    }
    await devices.updateOne({ _id: row._id, 'pendingNetworkEvents.0._id': pending[0]._id },
      { $unset: { pendingNetworkEvents: '' } });
  }
}

async function ingest(db, scan) {
  const { summary, stamp, source } = scan;
  if (!summary.discovered) return summary;
  const devices = db.collection('network_devices');
  const sweeps = db.collection('network_sweep_state');
  if (stamp) {
    const prior = await sweeps.findOne({ _id: source });
    if (prior?.lastSweepStartedAt >= stamp) {
      return { ...summary, replayed: true };
    }
  }
  const rows = await devices.find({}, { projection: {
    ip: 1, mac: 1, scanSource: 1, sightings: 1, lastSeen: 1, status: 1, hostname: 1, vendor: 1,
    pendingNetworkEvents: 1, networkRevision: 1, identityConflict: 1
  } }).toArray();
  await flushHistory(db, rows);
  const { changes, seen } = planChanges(rows, scan);
  if (changes.length) {
    const result = await devices.bulkWrite(changes);
    const inserted = Object.keys(result.upsertedIds || {}).map(i => seen[i]).filter(Boolean);
    await activityEvents.devicesFirstSeen(db, inserted, { scanSource: source });
    const pending = changes.map(({ updateOne }) => updateOne.update.$set)
      .filter(set => set.pendingNetworkEvents)
      .map(set => ({ _id: set.pendingNetworkEvents[0].deviceId, pendingNetworkEvents: set.pendingNetworkEvents }));
    if (result.matchedCount + result.upsertedCount < changes.length) {
      throw new Error('Concurrent network inventory update. Retry the sweep.');
    }
    await flushHistory(db, pending);
  }
  if (stamp) {
    await sweeps.updateOne({ _id: source }, { $max: { lastSweepStartedAt: stamp } }, { upsert: true });
  }
  return summary;
}

// Serialize the read/plan/write boundary across collector requests in Data.
function applyScanResults(db, devices, options = {}) {
  const scan = prepareScan(devices, options);
  const previous = writes.get(db) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => ingest(db, scan));
  writes.set(db, next);
  return next;
}

module.exports = { applyScanResults };
