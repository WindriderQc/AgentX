'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summary, trial } = require('../../../scripts/hermes-thinking-trial');
const { ARMS, DEFAULT_FIXTURES, exactPairedP, modelFailure, planCells, summarizeTrial } = require('../../../src/services/qualification/thinkingTrial');

const host = 'http://candidate.test:11434';
const fingerprint = 'a'.repeat(64);
const args = ['trial-round-1', host, fingerprint, '1', 'sum-sign,ttl-lru-cache'];
const budget = { turns: 3, toolCalls: 2, inputTokens: 900, outputTokens: 300 };

function setup(execute = async () => ({ receipt: { fingerprint: 'r' }, coreCellBudget: budget })) {
  const events = [], steps = [];
  const heartbeat = { ready: Promise.resolve(), assertActive: jest.fn(),
    drainHosts: async () => steps.push('stop-hosts'), drain: async () => steps.push('stop-admission') };
  const deps = {
    harness: { executeHarnessTarget: jest.fn(execute), getHarnessTargets: async () => ({ targets: [{ id: 'hermes-local',
      adapter: { name: 'hermes-native' }, tier: 'local', mode: 'native_agent', fingerprint, available: true,
      nativePolicy: { networkDestinations: ['http:candidate.test:11434', 'ollama'] } }] }) },
    claims: { acquireBenchmarkClaims: jest.fn(async () => [host]), startBenchmarkClaimHeartbeat: () => heartbeat,
      releaseBenchmarkClaims: async () => { steps.push('release');
        return { released: 1, details: [{ releaseReceipt: {} }], workloadAdmission: { released: true } }; } },
    core: { getBenchmarkClaimIdentity: () => ({ claimBatchId: args[0] }) },
    emit: event => events.push(event)
  };
  return { deps, events, steps, cells: () => events.filter(event => event.event === 'cell') };
}

test('one round holds a single claim and gives both arms the same prompt, seed and limits', async () => {
  const { deps, events, steps, cells } = setup();
  await trial(args, deps);
  expect(deps.claims.acquireBenchmarkClaims).toHaveBeenCalledTimes(1);
  expect(steps).toEqual(['stop-hosts', 'release', 'stop-admission']);
  expect(events.map(event => event.event)).toEqual(['intent', 'admitted', 'cell', 'cell', 'cell', 'cell', 'release', 'verified']);
  expect(cells().map(cell => [cell.repoFixture.id, cell.arm])).toEqual([
    ['sum-sign', 'off'], ['sum-sign', 'on'], ['ttl-lru-cache', 'on'], ['ttl-lru-cache', 'off']]);
  const [off, on] = deps.harness.executeHarnessTarget.mock.calls.map(([call]) => call);
  expect(off.promptText).toBe(on.promptText);
  expect(off.parameters).toEqual({ thinking: false, maxTokens: 4096, timeoutMs: 600000, seed: 1 });
  expect(on.parameters).toEqual({ thinking: true, maxTokens: 32768, timeoutMs: 600000, seed: 1 });
  expect(off.batchFingerprint).toBe(on.batchFingerprint);
});

test('a model failure is counted and the round goes on', async () => {
  const failure = Object.assign(new Error('executor failed: HERMES_NATIVE_OUTPUT_TRUNCATED'), { code: 'EXECUTOR_FAILED', coreCellBudget: budget });
  let calls = 0;
  const { deps, events, cells } = setup(async () => { calls += 1; if (calls === 2) throw failure; return { receipt: {}, coreCellBudget: budget }; });
  await trial(args, deps);
  expect(cells().map(cell => cell.outcome)).toEqual(['passed', 'truncated', 'passed', 'passed']);
  expect(cells()[1].usage.outputTokens).toBe(300);
  expect(events.at(-1).event).toBe('verified');
});

test('an infrastructure error stops the round, releases the host and is never scored', async () => {
  const { deps, events, steps, cells } = setup(async () => { throw Object.assign(new Error('gone'), { code: 'HARNESS_BROKER_UNAVAILABLE' }); });
  await expect(trial(args, deps)).rejects.toThrow('gone');
  expect(cells().map(cell => cell.outcome)).toEqual(['infrastructure']);
  expect(steps).toEqual(['stop-hosts', 'release', 'stop-admission']);
  expect(events.at(-1).event).toBe('release');
  expect(() => summarizeTrial(events)).toThrow('No trial cell');
});

test('bad input and a protected host never reach the claim', async () => {
  const { deps } = setup();
  for (const change of [{ 0: 'x' }, { 2: 'short' }, { 3: '0' }, { 4: 'missing' }, { 4: 'sum-sign,sum-sign' }]) {
    await expect(trial(Object.assign([...args], change), deps)).rejects.toThrow();
  }
  const previous = process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
  process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = host;
  try { await expect(trial(args, deps)).rejects.toMatchObject({ code: 'BENCHMARK_HOST_PROTECTED' }); }
  finally {
    if (previous === undefined) delete process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
    else process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = previous;
  }
  expect(deps.claims.acquireBenchmarkClaims).not.toHaveBeenCalled();
});

test.each([
  [{ code: 'EXECUTION_BUDGET_EXCEEDED' }, 'budget'], [{ code: 'EXECUTION_TIMEOUT' }, 'timeout'],
  [{ code: 'EXECUTOR_FAILED', message: 'executor failed: HERMES_NATIVE_TURN_LIMIT' }, 'budget'],
  [{ code: 'EXECUTOR_FAILED', message: 'executor failed: HERMES_NATIVE_WORKER_FAILED' }, 'unfinished'],
  [{ code: 'EXECUTOR_FAILED', message: 'executor failed: HERMES_NATIVE_ROUTE_DRIFT' }, null],
  [{ code: 'BUDGET_COUNT_MISMATCH' }, null],
  [{ code: 'EXECUTION_TIMEOUT', coreCellBudget: { turns: 0 } }, null]
])('%j is classified as %s', (error, outcome) => {
  expect(modelFailure({ message: '', coreCellBudget: budget, ...error })).toBe(outcome);
});

test('successive attempts swap which arm goes first', () => {
  const tasks = DEFAULT_FIXTURES.map(id => ({ id }));
  const first = attempt => planCells(tasks, attempt).filter((_, index) => index % 2 === 0).map(cell => cell.arm);
  expect(first(1)).toEqual(['off', 'on', 'off', 'on', 'off', 'on']);
  expect(first(2)).toEqual(['on', 'off', 'on', 'off', 'on', 'off']);
});

function cell(fixture, attempt, arm, outcome, change = {}) {
  return { event: 'cell', batchId: 'round-' + attempt, targetFingerprint: fingerprint, arm, attempt, outcome,
    parameters: { ...ARMS[arm], seed: attempt }, repoFixture: { id: fixture, fingerprint: 'f' }, promptFingerprint: 'p',
    durationMs: arm === 'on' ? 3000 : 1000, usage: budget, ...change };
}

test('the summary compares complete pairs and keeps incomplete ones visible', () => {
  const events = [
    cell('a', 1, 'off', 'tests_failed'), cell('a', 1, 'on', 'passed'), cell('b', 1, 'off', 'passed'), cell('b', 1, 'on', 'passed'),
    { event: 'verified', batchId: 'round-1' }, cell('a', 2, 'on', 'truncated'), cell('a', 2, 'off', 'passed'), cell('b', 2, 'off', 'passed')
  ];
  const result = summarizeTrial(events);
  expect(result).toMatchObject({ pairs: 3, bothPassed: 1, onlyOffPassed: 1, onlyOnPassed: 1, neitherPassed: 0, exactPairedP: 1,
    incompletePairs: 1, unverifiedBatches: ['round-2'],
    arms: { off: { cells: 3, passed: 2, outcomes: { tests_failed: 1, passed: 2 }, medianDurationMs: 1000 },
      on: { cells: 3, passed: 2, outcomes: { passed: 2, truncated: 1 }, totalDurationMs: 9000, outputTokens: 900 } },
    fixtures: { a: { pairs: 2, onlyOffPassed: 1, onlyOnPassed: 1 }, b: { pairs: 1, bothPassed: 1 } } });
});

test('refused tool calls are kept for passed and failed cells', async () => {
  const refused = [{ tool: 'patch', code: 'PATH_MISSING', count: 2 }];
  const outcomes = [
    () => ({ receipt: { fingerprint: 'r', toolErrors: refused }, coreCellBudget: budget }),
    () => { throw Object.assign(new Error('executor failed: HERMES_NATIVE_TURN_LIMIT'), { code: 'EXECUTOR_FAILED', coreCellBudget: budget, toolErrors: refused }); },
    () => { throw Object.assign(new Error('failed'), { code: 'HARNESS_EXECUTION_FAILED', coreCellBudget: budget,
      executionReceipt: { evidence: { tests: [{ status: 'failed' }] }, toolErrors: refused } }); },
    () => ({ receipt: { fingerprint: 'r', toolErrors: [] }, coreCellBudget: budget })
  ];
  const { deps, events, cells } = setup(async () => outcomes.shift()());
  await trial(args, deps);
  expect(cells().map(cell => [cell.outcome, cell.toolErrors.length])).toEqual([['passed', 1], ['budget', 1], ['tests_failed', 1], ['passed', 0]]);
  const { arms } = summarizeTrial(events);
  expect([arms.off.refusedToolCalls, arms.on.refusedToolCalls]).toEqual([{ PATH_MISSING: 2 }, { PATH_MISSING: 4 }]);
});

test('the summary reads events out of a stream that also holds service logs', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-trial-'));
  const file = path.join(directory, 'round.jsonl');
  try {
    const lines = [cell('a', 1, 'off', 'passed'), cell('a', 1, 'on', 'passed')].map(event => JSON.stringify(event));
    fs.writeFileSync(file, ['2027-01-01 info: claim renewed', lines[0], '{"level":"info"}', lines[1], ''].join('\n'));
    expect(summary([file])).toMatchObject({ pairs: 1, bothPassed: 1 });
    fs.writeFileSync(file, lines[0].slice(0, -5));
    expect(() => summary([file])).toThrow(SyntaxError);
  } finally { fs.rmSync(directory, { recursive: true }); }
});

test('the summary refuses duplicates and mixed conditions', () => {
  const pair = [cell('a', 1, 'off', 'passed'), cell('a', 1, 'on', 'passed')];
  expect(() => summarizeTrial([...pair, pair[0]])).toThrow('Duplicate');
  expect(() => summarizeTrial([pair[0], { ...pair[1], targetFingerprint: 'other' }])).toThrow('targets');
  expect(() => summarizeTrial([pair[0], { ...pair[1], promptFingerprint: 'other' }])).toThrow('changed');
  expect(() => summarizeTrial([pair[0], { ...pair[1], parameters: ARMS.off }])).toThrow('parameters');
  expect(() => summarizeTrial([pair[0]])).toThrow('No complete pair');
});

test('the exact paired test matches known binomial values', () => {
  expect(exactPairedP(0, 0)).toBe(1);
  expect(exactPairedP(0, 6)).toBeCloseTo(0.03125, 10);
  expect(exactPairedP(1, 9)).toBeCloseTo(0.021484375, 10);
  expect(exactPairedP(5, 5)).toBe(1);
});
