'use strict';

const { wilsonInterval } = require('./passAtK');

// Both arms leave sampling to the model's own defaults and share one seed per
// pair. Only the thinking switch and the room it needs differ: `off` keeps the
// coding worker's reply allowance.
const CELL_TIMEOUT_MS = 600_000;
const ARMS = Object.freeze({
  off: Object.freeze({ thinking: false, maxTokens: 4096, timeoutMs: CELL_TIMEOUT_MS }),
  on: Object.freeze({ thinking: true, maxTokens: 32_768, timeoutMs: CELL_TIMEOUT_MS })
});
const DEFAULT_FIXTURES = Object.freeze(['expression-evaluator', 'csv-stream-parser', 'ttl-lru-cache',
  'json-patch-atomic', 'worker-plan-multifile', 'scheduler-dedup-refactor']);
const FAILURES = Object.freeze({
  OUTPUT_TRUNCATED: 'truncated', TURN_LIMIT: 'budget', BUDGET_EXCEEDED: 'budget',
  RESULT_INVALID: 'unfinished', WORKER_FAILED: 'unfinished'
});

// Alternate which arm goes first so cache warmth and drift favour neither.
function planCells(tasks, attempt) {
  return tasks.flatMap((task, index) => {
    const order = (index + attempt) % 2 ? ['off', 'on'] : ['on', 'off'];
    return order.map(arm => ({ task, arm, attempt, parameters: { ...ARMS[arm], seed: attempt } }));
  });
}

// Name what the agent did wrong, or null when the cell says nothing about the
// model. A null outcome must stop the run instead of counting against an arm.
function modelFailure(error) {
  if (error.executionReceipt?.evidence?.tests?.some(test => test.status === 'failed')) return 'tests_failed';
  if (!error.coreCellBudget?.turns) return null;
  if (error.code === 'EXECUTION_BUDGET_EXCEEDED') return 'budget';
  if (error.code === 'EXECUTION_TIMEOUT') return 'timeout';
  if (error.code !== 'EXECUTOR_FAILED') return null;
  return FAILURES[/HERMES_NATIVE_([A-Z_]+)/.exec(error.message)?.[1]] || null;
}

// Two-sided exact McNemar test on the pairs where only one arm passed.
function exactPairedP(onlyOff, onlyOn) {
  const n = onlyOff + onlyOn;
  let term = 0.5 ** n;
  let tail = 0;
  for (let k = 0; k <= Math.min(onlyOff, onlyOn); k += 1) {
    tail += term;
    term *= (n - k) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function countPairs(pairs) {
  const counts = { pairs: pairs.length, bothPassed: 0, onlyOffPassed: 0, onlyOnPassed: 0, neitherPassed: 0 };
  for (const { off, on } of pairs) {
    const offPassed = off.outcome === 'passed', onPassed = on.outcome === 'passed';
    counts[offPassed ? (onPassed ? 'bothPassed' : 'onlyOffPassed') : (onPassed ? 'onlyOnPassed' : 'neitherPassed')] += 1;
  }
  return counts;
}

// Count refused tool calls by reason. They cost a turn but do not end the cell.
function countRefusals(cells) {
  const counts = {};
  for (const { code, count } of cells.flatMap(cell => cell.toolErrors || [])) counts[code] = (counts[code] || 0) + count;
  return counts;
}

function summarizeArm(cells) {
  const passed = cells.filter(cell => cell.outcome === 'passed').length;
  const outcomes = {};
  for (const { outcome } of cells) outcomes[outcome] = (outcomes[outcome] || 0) + 1;
  const total = key => cells.reduce((sum, cell) => sum + cell.usage[key], 0);
  return { cells: cells.length, passed, passRate: passed / cells.length, wilson95: wilsonInterval(passed, cells.length),
    outcomes, medianDurationMs: median(cells.map(cell => cell.durationMs)),
    totalDurationMs: cells.reduce((sum, cell) => sum + cell.durationMs, 0),
    outputTokens: total('outputTokens'), turns: total('turns'), toolCalls: total('toolCalls'),
    refusedToolCalls: countRefusals(cells) };
}

// Read the event streams of several batches. Only complete pairs measured under
// one target, prompt and fixture version are compared. Repeats of one fixture
// are not independent, so the per-fixture table matters more than the p-value.
function summarizeTrial(events) {
  const cells = events.filter(event => event.event === 'cell' && event.outcome !== 'infrastructure');
  if (!cells.length) throw new Error('No trial cell to summarize');
  if (new Set(cells.map(cell => cell.targetFingerprint)).size !== 1) throw new Error('Cells use different Hermes targets');
  const versions = new Map(), pairs = new Map();
  for (const cell of cells) {
    const version = [cell.repoFixture.fingerprint, cell.promptFingerprint].join(':');
    if ((versions.get(cell.repoFixture.id) || version) !== version) throw new Error(`Fixture ${cell.repoFixture.id} changed between cells`);
    versions.set(cell.repoFixture.id, version);
    const { seed: _seed, ...settings } = cell.parameters;
    if (Object.keys(ARMS[cell.arm]).some(key => ARMS[cell.arm][key] !== settings[key])) throw new Error('Cell parameters do not match their arm');
    const key = [cell.repoFixture.id, cell.attempt].join('#');
    const pair = pairs.get(key) || { fixture: cell.repoFixture.id };
    if (pair[cell.arm]) throw new Error(`Duplicate ${cell.arm} cell for ${key}`);
    pair[cell.arm] = cell;
    pairs.set(key, pair);
  }
  const complete = [...pairs.values()].filter(pair => pair.off && pair.on);
  if (!complete.length) throw new Error('No complete pair to compare');
  const verified = new Set(events.filter(event => event.event === 'verified').map(event => event.batchId));
  const counts = countPairs(complete);
  return {
    targetFingerprint: cells[0].targetFingerprint, ...counts,
    exactPairedP: exactPairedP(counts.onlyOffPassed, counts.onlyOnPassed),
    incompletePairs: pairs.size - complete.length,
    unverifiedBatches: [...new Set(cells.map(cell => cell.batchId))].filter(id => !verified.has(id)),
    arms: { off: summarizeArm(complete.map(pair => pair.off)), on: summarizeArm(complete.map(pair => pair.on)) },
    fixtures: Object.fromEntries([...versions.keys()].map(id => [id, countPairs(complete.filter(pair => pair.fixture === id))]))
  };
}

module.exports = { ARMS, CELL_TIMEOUT_MS, DEFAULT_FIXTURES, exactPairedP, modelFailure, planCells, summarizeTrial };
