'use strict';

const { observationRules } = require('./networkObservation');

const ACTIVE_WINDOW_MS = 90_000;
const SILENT_AFTER_MS = 5 * 60_000;

// Registration means expected until an operator explicitly retires the id.
// Heartbeats prove the worker can poll, not that it can produce a usable scan.
function describeScanner(doc, now = Date.now(), ttl = observationRules().onlineTtlMs) {
  const age = value => {
    const ms = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(ms) && ms <= now ? now - ms : Infinity;
  };
  const retired = doc.retiredAt != null;
  const active = !retired && age(doc.lastSeen) < ACTIVE_WINDOW_MS;
  const fresh = !retired && age(doc.lastScanAt) <= ttl;
  const state = retired ? 'retired' : !active ? 'silent' : !fresh ? 'stale' : 'covered';
  // Give new installations time for the first scheduled sweep and keep a
  // short restart out of the alert feed even when the UI shows a late poll.
  const alertReason = retired ? null
    : age(doc.lastSeen) > SILENT_AFTER_MS ? 'silent'
    : !fresh && age(doc.firstSeen) > ttl ? 'stale' : null;
  return { ...doc, active, fresh, state, alertReason };
}

function summarizeCoverage(scanners) {
  const expected = scanners.filter(s => s.state !== 'retired');
  const covered = expected.filter(s => s.state === 'covered').length;
  return {
    expected: expected.length, covered, retired: scanners.length - expected.length,
    active: expected.filter(s => s.active).length,
    fresh: expected.filter(s => s.fresh).length,
    status: !expected.length ? 'unconfigured' : covered === expected.length ? 'complete'
      : covered ? 'partial' : 'unavailable'
  };
}

module.exports = { ACTIVE_WINDOW_MS, SILENT_AFTER_MS, describeScanner, summarizeCoverage };
