const { describeScanner, summarizeCoverage } = require('../../services/networkCoverage');

const now = Date.parse('2026-01-01T12:00:00Z');
const ago = minutes => new Date(now - minutes * 60000);
const describe = fields => describeScanner({
  firstSeen: ago(120), lastSeen: ago(0), lastScanAt: ago(10), ...fields
}, now, 1800000);

test('heartbeat, scan and retirement are independent, with startup and reboot grace', () => {
  expect(describe({ lastSeen: ago(2) })).toMatchObject({ state: 'silent', fresh: true, alertReason: null });
  expect(describe({ lastSeen: ago(6) })).toMatchObject({ alertReason: 'silent' });
  expect(describe({ lastScanAt: ago(31) })).toMatchObject({ active: true, alertReason: 'stale' });
  expect(describe({ lastScanAt: null, firstSeen: ago(1) })).toMatchObject({ state: 'stale', alertReason: null });
  expect(describe({ lastScanAt: ago(-1) }).fresh).toBe(false);
  const all = [describe({}), describe({ lastSeen: ago(7) }), describe({ lastScanAt: null }), describe({ retiredAt: ago(1) })];
  expect(summarizeCoverage(all)).toEqual({ status: 'partial', covered: 1, expected: 3, active: 2, fresh: 2, retired: 1 });
  expect(summarizeCoverage([]).status).toBe('unconfigured');
  expect(summarizeCoverage(all.slice(1)).status).toBe('unavailable');
});
