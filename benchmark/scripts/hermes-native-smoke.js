#!/usr/bin/env node
'use strict';

// One operator-approved repository cell. Invoke from Benchmark in the reserved
// queue window. The caller keeps the JSON event stream in its private run log.
const { fingerprint } = require('../../shared/workerContract');
const { assertBenchmarkHosts } = require('../../shared/benchmarkProtectedHosts');
const { loadRepoTasks } = require('../src/services/qualification/repoTaskFixtures');
const { nativeHarnessHost } = require('../src/services/benchmark/nativeHarnessHost');

async function smoke([batchId, host, targetFingerprint, fixtureId = 'sum-sign'], {
  harness = require('../src/services/benchmark/harnessBrokerClient'),
  claims = require('../src/services/benchmark/benchmarkClaimLifecycle'),
  core = require('../src/clients/coreApiClient'),
  emit = event => process.stdout.write(JSON.stringify(event) + '\n')
} = {}) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/.test(batchId || '') || !host || !/^[a-f0-9]{64}$/.test(targetFingerprint || '')) {
    throw new Error('Usage: node scripts/hermes-native-smoke.js BATCH_ID HOST_URL TARGET_FINGERPRINT [FIXTURE_ID]');
  }
  const task = loadRepoTasks().find(t => t.id === fixtureId);
  if (!task) throw new Error('Unknown product repository fixture');
  const catalog = await harness.getHarnessTargets({ force: true });
  const target = catalog.targets.find(t => t.fingerprint === targetFingerprint && t.available);
  if (!target || target.id !== 'hermes-local' || nativeHarnessHost(target) !== host) throw new Error('Hermes target or host drift');
  await assertBenchmarkHosts({ hosts: [host] });
  const repoFixture = { id: task.id, fingerprint: task.fixtureFingerprint };
  const promptText = [
    task.instructions, 'Work in /work. Use read_file to inspect the source, then patch or write_file to apply the repair.',
    'Edit only ' + task.fixture.allowedPaths.join(', ') + '. The evaluator runs tests separately. Finish with a short summary.'
  ].join('\n');
  const parameters = { temperature: 0, maxTokens: 2048, timeoutMs: 240_000, thinking: false };
  const cellId = [batchId, target.id, task.id].join(':');
  const requestId = 'benchmark:' + batchId;
  const intent = { batchId, requestId, cellId, host, targetFingerprint, repoFixture, promptFingerprint: fingerprint(promptText), parameters };
  const batchFingerprint = fingerprint(intent);
  emit({ event: 'intent', ...intent, batchFingerprint });
  const durationMs = 600_000;
  const controller = new AbortController();
  const claimed = await claims.acquireBenchmarkClaims([host], batchId, durationMs, { requestId });
  let heartbeat;
  const cancel = () => controller.abort(new Error('Smoke interrupted'));
  const timer = setTimeout(cancel, parameters.timeoutMs);
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    heartbeat = claims.startBenchmarkClaimHeartbeat(claimed, batchId, durationMs,
      { onFatal: error => controller.abort(error) });
    await heartbeat.ready;
    heartbeat.assertActive();
    const claim = core.getBenchmarkClaimIdentity(host, batchId);
    if (claimed.length !== 1 || claimed[0] !== host || !claim) throw new Error('Missing Core claim');
    emit({ event: 'admitted', batchId, host, claim });
    const { receipt, coreCellBudget } = await harness.executeHarnessTarget({
      batchId, cellId, batchFingerprint, target, repoFixture, promptText, parameters,
      runtimeClaims: [{ host, ...claim }], signal: controller.signal
    });
    heartbeat.assertActive();
    emit({ event: 'cell', batchId, receipt, coreCellBudget });
    if (receipt.finalState !== 'succeeded' || !receipt.result.contractSatisfied || receipt.usage.toolCalls < 1
      || receipt.usage.turns < 2 || receipt.usage.costNanodollars !== 0) throw new Error('Native fixture did not pass');
  } finally {
    clearTimeout(timer);
    try {
      await heartbeat?.drainHosts();
      const release = await claims.releaseBenchmarkClaims(claimed, batchId);
      emit({ event: 'release', batchId, release });
      if (release.failed || release.released !== 1 || !release.details[0].releaseReceipt
        || !release.workloadAdmission?.released) throw new Error('Restoration or admission release unverified');
    } finally {
      await heartbeat?.drain();
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
  emit({ event: 'verified', batchId, batchFingerprint });
}

if (require.main === module) smoke(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({ event: 'failed', code: error.code, error: error.message,
    coreCellBudget: error.coreCellBudget }) + '\n');
  process.exitCode = 1;
});

module.exports = { smoke };
