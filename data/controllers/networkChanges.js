'use strict';

const { ObjectId } = require('mongodb');

// Merge two indexed, bounded reads. A first inventory record is not a
// confirmed arrival. In particular, a reassignment can share its timestamp.
// Never attribute an old first observation to the latest scanner.
module.exports = async function networkChanges(req, res, next) {
  try {
    const { since, before, limit = '10' } = req.query;
    const from = new Date(Number(since));
    const cursor = typeof before === 'string' && /^(\d{1,13})-([a-f0-9]{24})-([01])$/.exec(before);
    if (typeof since !== 'string' || !/^\d{1,13}$/.test(since) ||
        typeof limit !== 'string' || !/^(?:[1-9]|1\d|20)$/.test(limit) ||
        (before !== undefined && (!cursor || Number(cursor[1]) < +from))) {
      return res.status(400).json({ status: 'error', message: 'Invalid change window, cursor or limit' });
    }
    const size = Number(limit);
    const read = (collection, field, rank, projection) => {
      const filter = { [field]: { $gte: from } };
      if (cursor) {
        const at = new Date(Number(cursor[1]));
        const operator = rank < Number(cursor[3]) ? '$lte' : '$lt';
        filter.$or = [{ [field]: { $lt: at } }, { [field]: at, _id: { [operator]: new ObjectId(cursor[2]) } }];
      }
      return req.app.locals.db.collection(collection).find(filter, { projection })
        .sort({ [field]: -1, _id: -1 }).limit(size + 1).toArray();
    };
    const [history, records] = await Promise.all([
      read('network_device_history', 'at', 1, { deviceId: 1, at: 1, type: 1, reason: 1, scanSource: 1,
        ip: 1, mac: 1, previousIp: 1, previousMac: 1, reportedIp: 1 }),
      read('network_devices', 'firstSeen', 0, { firstSeen: 1, firstScanSource: 1, firstIp: 1, mac: 1, identityConflict: 1 })
    ]);
    const merged = [...history.map(event => ({ ...event, rank: 1 })),
      ...records.map(d => ({ _id: d._id, deviceId: d._id, type: 'network.first_record', at: d.firstSeen,
        scanSource: d.firstScanSource || null, ip: d.firstIp || null, mac: d.mac,
        currentConflict: Boolean(d.identityConflict), rank: 0 }))];
    merged.sort((a, b) => b.at - a.at || String(b._id).localeCompare(String(a._id)) || b.rank - a.rank);
    const last = merged[size - 1];
    res.json({ status: 'success', data: {
      events: merged.slice(0, size).map(({ rank, ...event }) => event),
      next: merged.length > size ? [+last.at, last._id, last.rank].join('-') : null
    } });
  } catch (error) { next(error); }
};
