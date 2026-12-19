'use strict';

const RULE = 'network-collector-unavailable';
const METRIC = 'network_collector_unavailable';

// Run inside the singleton network watch. Data owns both grace periods.
// Never interpret a failed registry read or a missing id as recovery.
async function checkCollectors(deps = {}) {
  const fetchData = deps.fetchData || require('./dataServiceClient').fetchData;
  const { response, body } = await fetchData('/api/v1/network/agents');
  if (!response.ok || !Array.isArray(body?.data?.scanners)) throw new Error('Network registry unavailable');
  const Alert = deps.Alert || require('../../models/Alert');
  const evaluate = deps.evaluateEvent || (event => require('./alertService').evaluateEvent(event));
  const healthy = [];
  for (const scanner of body.data.scanners) {
    const id = scanner.scannerId;
    if (typeof id !== 'string' || !id) continue;
    if (scanner.state === 'retired' || scanner.state === 'covered') {
      healthy.push(id);
      continue;
    }
    if (!['silent', 'stale'].includes(scanner.alertReason)) continue;
    const silent = scanner.alertReason === 'silent';
    const last = silent ? scanner.lastSeen : scanner.lastScanAt;
    await evaluate({
      component: 'network', metric: METRIC, value: 1, threshold: 0, source: 'network-collector-watch',
      additionalData: {
        incidentKey: 'collector:' + id, scannerId: id,
        reason: silent ? 'No heartbeat for over five minutes' : 'No recent successful scan',
        lastReport: last || 'never'
      }
    });
  }
  if (!healthy.length) return;
  await Alert.updateMany({
    ruleId: RULE, status: { $in: ['active', 'acknowledged'] },
    'context.additionalData.scannerId': { $in: healthy }
  }, { $set: {
    status: 'resolved', 'resolution.resolved': true, 'resolution.resolvedBy': 'system',
    'resolution.resolvedAt': new Date(), 'resolution.resolutionMethod': 'auto-recovery',
    'resolution.comment': 'Data confirmed coverage or explicit retirement of this collector.'
  } });
}

module.exports = { RULE, METRIC, checkCollectors };
