'use strict';

const { prepareEvaluation, matrix } = require('../../../src/services/collaboration/plan');
const { runEvaluation } = require('../../../src/services/collaboration/evaluation');
const { summarize } = require('../../../src/services/collaboration/report');

function response(content) {
  return { content, doneReason: 'stop', metrics: { promptEvalCount: 11, evalCount: 7 } };
}

test.each([
  ['math', [256, 1792, 1024, 5120], 360, 583680],
  ['repo', [1088, 960, 1024, 5120], 780, 1048320]
])('five paired %s seeds preserve the first run and the full standalone allowance', (suite, caps, calls, maxGeneratedTokens) => {
  const { plan } = prepareEvaluation({ suite, repeats: 5 });
  expect(plan).toMatchObject({ seeds: [101, 1101, 2101, 3101, 4101], calls, maxGeneratedTokens });
  expect(Object.values(plan.caps)).toEqual(caps);
  const pairs = matrix(plan);
  const seeds = pairs.flatMap(pair => Array.from({ length: 5 }, (_, i) => pair.seed + i));
  expect(new Set(seeds).size).toBe(seeds.length);
  expect(pairs.filter(p => p.repeat === 1)).toEqual(matrix(prepareEvaluation({ suite }).plan));
  for (const seats of [2, 3, 4]) {
    for (const tokens of [256, 513, 1024, 4096]) {
      const { plan: p } = prepareEvaluation({ seats, suite, tokens });
      expect(p.caps.solo).toBe((2 * seats + 1) * tokens);
      expect(seats * (p.caps.draft + p.caps.revision) + p.caps.synthesis).toBe(p.caps.solo);
    }
  }
});

test('drafts belong to one task and repetition, including when the first team rotates', async () => {
  const opts = prepareEvaluation({ seats: 3, repeats: 3, tasks: ['digit-sum-of-a-factorial', 'bounded-integer-solutions'] });
  let serial = 0;
  const callModel = jest.fn(async () => response('CHECK: note ' + (++serial) + '\n' + serial));
  const onDispatch = jest.fn();
  const { rows, report } = await runEvaluation({ ...opts, callModel, onDispatch });
  expect(callModel).toHaveBeenCalledTimes(96);
  expect(onDispatch).toHaveBeenCalledTimes(96);
  expect(report.execution).toMatchObject({ calls: 96, reusedDrafts: 36, inputTokens: 1056, outputTokens: 672 });
  expect(report.bySeed.map(s => s.seed)).toEqual(opts.plan.seeds);
  expect(report.comparisons.slice(0, 3).every(c => c.matchingDrafts === 6)).toBe(true);
  const hashes = new Set();
  for (const { taskId, repeat, order } of matrix(opts.plan)) {
    const group = rows.filter(r => r.taskId === taskId && r.repeat === repeat && r.strategy !== 'solo');
    const drafts = group[0].calls.slice(0, 3);
    expect(group[0].strategy).toBe(order.find(name => name !== 'solo'));
    expect(drafts.every(call => !call.reused)).toBe(true);
    for (const call of drafts) hashes.add(call.answerHash);
    for (const row of group.slice(1)) {
      expect(row.calls.slice(0, 3)).toEqual(drafts.map(c => ({ ...c, reused: true })));
      expect(row.draftMs).toBe(group[0].draftMs);
    }
  }
  expect(hashes.size).toBe(18);
  expect(onDispatch.mock.calls.filter(([c]) => c.phase === 'draft')).toHaveLength(18);
  expect(JSON.stringify(rows)).not.toContain('CHECK: note');
  const reused = rows.find(row => row.calls[0].reused);
  reused.calls[0].reused = false;
  expect(() => summarize(opts.plan, rows, false)).toThrow(/protocol/);
  reused.calls[0].reused = true;
  reused.calls[0].answerHash = 'unrelated';
  expect(() => summarize(opts.plan, rows, false)).toThrow(/Shared draft receipts/);
  const solo = rows.find(row => row.strategy === 'solo').calls[0];
  solo.tokensOut = solo.cap + 1;
  expect(() => summarize(opts.plan, rows, false)).toThrow(/protocol/);
});

test('identical chair inputs can still produce different verdicts, and remain separate measured calls', async () => {
  const opts = prepareEvaluation({ tasks: ['digit-sum-of-a-factorial'] });
  const answers = Array(12).fill('1');
  answers[8] = '189';
  const { report } = await runEvaluation({ ...opts, callModel: async () => response(answers.shift()) });
  expect(report.comparisons[0]).toMatchObject({ matchingChairInputs: 1, discordantChairVerdicts: 1, wins: 1 });
  expect(report.bySeed[0].passed).toEqual({ solo: 0, independent: 0, council: 1, board: 0 });
  expect(answers).toEqual([]);
});

test('stored v1 rows without reuse metadata can still be summarized', async () => {
  const opts = prepareEvaluation({ tasks: ['digit-sum-of-a-factorial'] });
  const { rows } = await runEvaluation({ ...opts, callModel: async () => response('189') });
  const legacy = { ...opts.plan, protocol: 'agentx.collaboration/v1', calls: 16, maxGeneratedTokens: 20480 };
  for (const key of ['caps', 'seeds', 'sharedDrafts', 'patchValidation']) delete legacy[key];
  for (const row of rows) {
    delete row.draftMs;
    for (const call of row.calls) {
      delete call.reused;
      if (call.phase !== 'solo') call.cap = legacy.tokens;
    }
  }
  const report = summarize(legacy, rows, false);
  expect(report.strategies.council.passed).toBe(1);
  expect(report).not.toHaveProperty('execution');
  expect(report).not.toHaveProperty('bySeed');
});
