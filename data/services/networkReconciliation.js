'use strict';

const { ObjectId } = require('mongodb');
const { isIPv4, isScanTarget, sanitizeDevice } = require('../utils/networkInput');
const { observationRules } = require('./networkObservation');

const REQUIRED_MISSES = 2;

function canonicalMac(value) {
  return String(value || '').toUpperCase().replace(/-/g, ':');
}

function keyFor(device) {
  return device.mac ? canonicalMac(device.mac) : 'ip:' + device.ip;
}

function inRange(ip, cidr) {
  if (!isIPv4(ip) || !isScanTarget(cidr) || !cidr.includes('/')) return false;
  const [address, bits] = cidr.split('/');
  const prefix = value => value.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0) >>> (32 - Number(bits));
  return Number(bits) < 32 && prefix(ip) === prefix(address);
}

// A legacy row is evidence from one vantage. Preserve its MAC spelling and
// database ID, including when another historical row shares the same key.
function sightings(row) {
  if (Array.isArray(row?.sightings)) return row.sightings;
  if (!row?.scanSource || !row.lastSeen) return [];
  return [{
    source: row.scanSource, ip: row.ip, lastSeen: row.lastSeen,
    misses: row.status === 'offline' ? REQUIRED_MISSES : 0, confirmations: 1
  }];
}

function prepareScan(devices, options) {
  const reported = Array.isArray(devices) ? devices : [];
  const byKey = new Map();
  const claims = new Map();
  const conflicts = new Set();
  let rejected = 0;
  for (const raw of reported) {
    const device = sanitizeDevice(raw);
    if (!device) { rejected++; continue; }
    device.mac = canonicalMac(device.mac);
    const key = keyFor(device);
    const prev = byKey.get(key);
    if (prev && prev.ip !== device.ip) conflicts.add(key);
    if (device.mac) {
      const other = claims.get(device.ip);
      if (other && other !== key) { conflicts.add(key); conflicts.add(other); }
      claims.set(device.ip, key);
    }
    byKey.set(key, { ...device, hostname: device.hostname || prev?.hostname || '', vendor: device.vendor || prev?.vendor || '' });
  }
  // A MAC-less observation cannot identify a second device at the same address.
  for (const ip of claims.keys()) byKey.delete('ip:' + ip);

  const { scanSource = 'unknown', cidr, requestId, sweepStartedAt, pruneMissing } = options;
  const now = new Date();
  const hasStamp = sweepStartedAt !== undefined;
  const scheduled = !requestId && Number.isSafeInteger(sweepStartedAt) &&
    sweepStartedAt > 0 && sweepStartedAt <= now.getTime() + 60000;
  const complete = scheduled && options.complete !== false && byKey.size > 0 && !rejected && !conflicts.size &&
    [...byKey.values()].every(d => inRange(d.ip, cidr));
  const prune = !!(pruneMissing && complete);
  // Older collectors send successful periodic reports without a sweep clock.
  // Allow positive observations during rollout, never infer missing devices.
  const reliable = complete || (!hasStamp && !requestId && options.complete !== false &&
    !rejected && !conflicts.size && byKey.size > 0);
  const summary = { complete, reliable, discovered: byKey.size, updated: 0, markedOffline: 0, rejected };
  if (pruneMissing && !prune) {
    summary.pruneSkipped = byKey.size ? 'not a complete scheduled subnet sweep' : 'no valid device reported';
  }
  return { byKey, claims, conflicts, summary, source: scanSource, cidr, now, prune, complete,
    stamp: scheduled ? sweepStartedAt : null };
}

function groupByKey(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function planChanges(rows, scan) {
  const { source, byKey, claims, conflicts, prune, cidr, now, stamp, summary } = scan;
  const groups = groupByKey(rows);
  const changes = [];
  const seen = [];
  const cutoff = now.getTime() - observationRules().onlineTtlMs;
  const fresh = s => s.misses < REQUIRED_MISSES && new Date(s.lastSeen).getTime() >= cutoff;

  // Match against the pre-sweep owner, before applying IP swaps in either order.
  const previousOwners = new Map();
  const otherClaims = new Map();
  for (const row of rows) {
    if (!row.mac || (row.status !== 'online' && !row.identityConflict)) continue;
    const prior = sightings(row);
    for (const sighting of prior) {
      if (sighting.source !== source && fresh(sighting)) otherClaims.set(sighting.ip, keyFor(row));
    }
    const previous = prior.find(s => s.source === source && fresh(s));
    if (previous) previousOwners.set(previous.ip, row);
  }

  function stage(row, set, events) {
    const deviceId = row?._id || new ObjectId();
    const pending = events.map(({ type, ...meta }) => ({
      _id: new ObjectId(), deviceId, at: now, type: 'network.' + type, scanSource: source,
      ip: set.ip || row?.ip, mac: set.mac || row?.mac || '', ...meta
    }));
    if (pending.length) set.pendingNetworkEvents = pending;
    // Preserve concurrent owner edits. Only scanner-owned fields are touched.
    const filter = row ? { _id: row._id, networkRevision: row.networkRevision ?? null }
      : set.mac ? { mac: set.mac } : { ip: set.ip, mac: { $in: [null, ''] } };
    const update = { $set: set, $inc: { networkRevision: 1 } };
    if (!row) update.$setOnInsert = { _id: deviceId, firstSeen: now, firstScanSource: source, firstIp: set.ip, alias: '', notes: '' };
    changes.push({ updateOne: { filter, update, upsert: !row } });
    seen.push(row ? null : set);
  }

  for (const [key, device] of byKey) {
    // Loss of L2 visibility does not create a second identity or prove
    // presence of the old MAC. Keep its last positive sighting unchanged.
    if (!device.mac && (previousOwners.has(device.ip) || otherClaims.has(device.ip))) continue;
    const matches = groups.get(key) || [];
    const row = matches[0];
    if (matches.length > 1 || conflicts.has(key)) {
      // Keep every conflicting row intact until the owner resolves identity.
      const targets = matches.length ? matches : [null];
      for (const target of targets) {
        if (target?.identityConflict) continue;
        const set = target ? {} : { ...device, status: 'unconfirmed', scanSource: source, sightings: [] };
        stage(target, { ...set, identityConflict: true }, [{ type: 'device_identity_conflict' }]);
      }
      continue;
    }

    const prior = sightings(row);
    const own = prior.find(s => s.source === source);
    if (stamp && own?.lastSweep >= stamp) continue;
    const others = prior.filter(s => s.source !== source);
    const competing = otherClaims.get(device.ip);
    const disagrees = others.some(s => fresh(s) && s.ip !== device.ip) ||
      Boolean(competing && competing !== key);
    const sameRun = own && fresh(own) && !own.misses && own.ip === device.ip;
    const next = {
      source, ip: device.ip, lastSeen: now, misses: 0,
      confirmations: disagrees ? 0 : Math.min(2, (sameRun ? own.confirmations || 0 : 0) +
        (summary.reliable ? 1 : 0)),
      lastSweep: stamp || own?.lastSweep || null
    };
    const current = [...others, next];
    const events = [];
    const set = {
      ip: disagrees && row?.ip ? row.ip : device.ip, mac: row?.mac || device.mac,
      hostname: device.hostname || row?.hostname || '', vendor: device.vendor || row?.vendor || '',
      status: disagrees ? 'unconfirmed' : 'online', scanSource: source, lastScanAt: now, lastSeen: now,
      sightings: current, identityConflict: disagrees
    };
    if (disagrees && !row?.identityConflict) {
      events.push({ type: 'device_identity_conflict', reportedIp: device.ip });
    }
    if (!disagrees && row?.ip && row.ip !== device.ip && device.mac) {
      events.push({ type: 'device_ip_changed', previousIp: row.ip });
    }
    const old = previousOwners.get(device.ip);
    if (summary.reliable && old && keyFor(old) !== key && device.mac && !disagrees &&
        !conflicts.has(keyFor(old)) && groups.get(keyFor(old)).length === 1) {
      events.push({ type: 'ip_reassigned', previousMac: old.mac });
    }
    if (row?.status === 'offline' && !disagrees) events.push({ type: 'device_returned' });
    stage(row, set, events);
    summary.updated++;
  }

  for (const row of rows) {
    const key = keyFor(row);
    if (byKey.has(key) || !['online', 'unconfirmed'].includes(row.status) || groups.get(key).length > 1) continue;
    const prior = sightings(row);
    const own = prior.find(s => s.source === source);
    if (!own || (stamp && own.lastSweep >= stamp)) continue;
    const replacement = claims.get(own.ip);
    if (byKey.has('ip:' + own.ip)) continue;
    const moved = summary.reliable && replacement && !conflicts.has(replacement) && !(groups.get(replacement)?.length > 1);
    // Positive evidence of a replacement retires this address immediately.
    // A mere absence needs consecutive full sweeps within the same coverage.
    if (!moved && !(prune && inRange(own.ip, cidr))) continue;
    const misses = moved ? REQUIRED_MISSES : Math.min(REQUIRED_MISSES, own.misses + 1);
    const current = prior.map(s => s !== own ? s : { ...s, misses, confirmations: 0, lastSweep: stamp || s.lastSweep });
    const offline = misses >= REQUIRED_MISSES && !current.some(fresh);
    const set = { sightings: current };
    const events = [];
    if (offline) {
      set.status = 'offline';
      summary.markedOffline++;
      events.push({ type: 'device_offline', reason: moved ? 'address_reassigned' : 'consecutive_misses' });
    }
    stage(row, set, events);
  }
  return { changes, seen };
}

module.exports = { prepareScan, planChanges };
