#!/usr/bin/env node
'use strict';

// One operator-approved round of paired repository cells, thinking off and on.
// Invoke from Benchmark in the reserved queue window and keep the JSON event
// stream in the private run log. `summary` only reads saved streams.
const fs = require('node:fs');
const { fingerprint } = require('../../shared/workerContract');
const { loadRepoTasks } = require('../src/services/qualification/repoTaskFixtures');
const { liveDependencies, repairPrompt, selectNativeTarget, withClaimedHost } = require('../src/services/qualification/nativeHermesCells');
const { CELL_TIMEOUT_MS, DEFAULT_FIXTURES, modelFailure, planCells, summarizeTrial } = require('../src/services/qualification/thinkingTrial');

const USAGE = 'Usage: node scripts/hermes-thinking-trial.js BATCH_ID HOST_URL TARGET_FINGERPRINT ATTEMPT [FIXTURE_ID,...]\n'
  + '       node scripts/hermes-thinking-trial.js summary EVENTS_FILE...';

async function trial([batchId, host, targetFingerprint, attemptText, fixtureList], overrides) {
  const deps = liveDependencies(overrides);
  const { harness, emit } = deps;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/.test(batchId || '') || !host
    || !/^[a-f0-9]{64}$/.test(targetFingerprint || '') || !/^[1-9]\d{0,3}$/.test(attemptText || '')) throw new Error(USAGE);
  const attempt = Number(attemptText);
  const ids = fixtureList ? fixtureList.split(',') : DEFAULT_FIXTURES;
  const available = new Map(loadRepoTasks(undefined, { extended: true }).map(task => [task.id, task]));
  if (new Set(ids).size !== ids.length || ids.some(id => !available.has(id))) throw new Error('Unknown or repeated repository fixture');
  const target = await selectNativeTarget({ host, targetFingerprint }, deps);
  const cells = planCells(ids.map(id => available.get(id)), attempt).map(({ task, arm, parameters }) => {
    const promptText = repairPrompt(task);
    return { task, promptText, record: { cellId: [batchId, task.id, arm].join(':'), arm, attempt, parameters,
      repoFixture: { id: task.id, fingerprint: task.fixtureFingerprint }, promptFingerprint: fingerprint(promptText) } };
  });
  const intent = { batchId, requestId: 'benchmark:' + batchId, host, targetFingerprint, cells: cells.map(cell => cell.record) };
  const batchFingerprint = fingerprint(intent);
  emit({ event: 'intent', ...intent, batchFingerprint });
  // Allow a minute per cell for sandbox startup and grading.
  const deadlineMs = cells.length * (CELL_TIMEOUT_MS + 60_000);
  await withClaimedHost({ batchId, host, claimMs: 2 * CELL_TIMEOUT_MS, deadlineMs }, deps,
    async ({ runtimeClaims, signal, assertActive }) => {
      for (const { promptText, record } of cells) {
        assertActive();
        const started = Date.now();
        const report = (outcome, budget, detail) => emit({ event: 'cell', batchId, targetFingerprint, ...record, outcome,
          durationMs: Date.now() - started, usage: budget && { turns: budget.turns, toolCalls: budget.toolCalls,
            inputTokens: budget.inputTokens, outputTokens: budget.outputTokens }, ...detail });
        try {
          const { receipt, coreCellBudget } = await harness.executeHarnessTarget({ batchId, cellId: record.cellId, batchFingerprint,
            target, repoFixture: record.repoFixture, promptText, parameters: record.parameters, runtimeClaims, signal });
          assertActive();
          report('passed', coreCellBudget, { toolErrors: receipt.toolErrors, receiptFingerprint: receipt.fingerprint });
        } catch (error) {
          const outcome = signal.aborted ? null : modelFailure(error);
          report(outcome || 'infrastructure', error.coreCellBudget, { code: error.code, error: error.message,
            toolErrors: error.executionReceipt?.toolErrors || error.toolErrors || [] });
          if (!outcome) throw error;
        }
      }
    });
  emit({ event: 'verified', batchId, batchFingerprint });
}

function summary(files) {
  if (!files.length) throw new Error(USAGE);
  // Benchmark's own log lines share standard output with the events.
  return summarizeTrial(files.flatMap(file => fs.readFileSync(file, 'utf8').split('\n')
    .filter(line => line.startsWith('{"event":')).map(line => JSON.parse(line))));
}

async function main([command, ...rest]) {
  if (command === 'summary') process.stdout.write(JSON.stringify(summary(rest), null, 2) + '\n');
  else await trial([command, ...rest]);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({ event: 'failed', code: error.code, error: error.message,
    coreCellBudget: error.coreCellBudget }) + '\n');
  process.exitCode = 1;
});

module.exports = { summary, trial };
