#!/usr/bin/env node
'use strict';

// One operator-approved repository cell. Invoke from Benchmark in the reserved
// queue window. The caller keeps the JSON event stream in its private run log.
const { fingerprint } = require('../../shared/workerContract');
const { loadRepoTasks } = require('../src/services/qualification/repoTaskFixtures');
const { liveDependencies, repairPrompt, selectNativeTarget, withClaimedHost } = require('../src/services/qualification/nativeHermesCells');

async function smoke([batchId, host, targetFingerprint, fixtureId = 'sum-sign'], overrides) {
  const deps = liveDependencies(overrides);
  const { harness, emit } = deps;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/.test(batchId || '') || !host || !/^[a-f0-9]{64}$/.test(targetFingerprint || '')) {
    throw new Error('Usage: node scripts/hermes-native-smoke.js BATCH_ID HOST_URL TARGET_FINGERPRINT [FIXTURE_ID]');
  }
  const task = loadRepoTasks(undefined, { extended: true }).find(t => t.id === fixtureId);
  if (!task) throw new Error('Unknown product repository fixture');
  const target = await selectNativeTarget({ host, targetFingerprint }, deps);
  const repoFixture = { id: task.id, fingerprint: task.fixtureFingerprint };
  const promptText = repairPrompt(task);
  const parameters = { temperature: 0, maxTokens: 2048, timeoutMs: 240_000, thinking: false };
  const cellId = [batchId, target.id, task.id].join(':');
  const requestId = 'benchmark:' + batchId;
  const intent = { batchId, requestId, cellId, host, targetFingerprint, repoFixture, promptFingerprint: fingerprint(promptText), parameters };
  const batchFingerprint = fingerprint(intent);
  emit({ event: 'intent', ...intent, batchFingerprint });
  await withClaimedHost({ batchId, host, claimMs: 600_000, deadlineMs: parameters.timeoutMs }, deps,
    async ({ runtimeClaims, signal, assertActive }) => {
      const { receipt, coreCellBudget } = await harness.executeHarnessTarget({
        batchId, cellId, batchFingerprint, target, repoFixture, promptText, parameters, runtimeClaims, signal
      });
      assertActive();
      emit({ event: 'cell', batchId, receipt, coreCellBudget });
      if (receipt.finalState !== 'succeeded' || !receipt.result.contractSatisfied || receipt.usage.toolCalls < 1
        || receipt.usage.turns < 2 || receipt.usage.costNanodollars !== 0) throw new Error('Native fixture did not pass');
    });
  emit({ event: 'verified', batchId, batchFingerprint });
}

if (require.main === module) smoke(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({ event: 'failed', code: error.code, error: error.message,
    coreCellBudget: error.coreCellBudget }) + '\n');
  process.exitCode = 1;
});

module.exports = { smoke };
