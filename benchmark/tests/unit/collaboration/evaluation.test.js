'use strict';

const { runEvaluation, parseDraft } = require('../../../src/services/collaboration/evaluation');
const { prepareEvaluation, matrix } = require('../../../src/services/collaboration/plan');
const { summarize } = require('../../../src/services/collaboration/report');
const { parse, main } = require('../../../scripts/collaboration-evaluation');

const tasks = ['remainder-of-a-large-power'];
const small = { suite: 'math', tasks, tokens: 256 };
test('owner commands take exactly one request ID, resume stays in the admitted live path', () => {
  for (const mode of ['stop', 'status']) {
    const args = ['--' + mode, '--request-id', 'trial-0001'];
    expect(parse(args)).toEqual({ mode, input: { requestId: 'trial-0001' } });
    expect(() => parse(['--' + mode])).toThrow();
    expect(() => parse([...args, '--live'])).toThrow();
    expect(() => parse([...args, '--model', 'other'])).toThrow();
  }
  expect(() => parse(['--dry-run', '--resume-from', 'trial-0001'])).toThrow();
  expect(() => parse(['--plan', '--recover-attempt', 'trial-0001'])).toThrow();
  expect(parse(['--live', '--resume-from', 'trial-0001', '--request-id', 'trial-0003',
    '--recover-attempt', 'trial-0002', '--model', 'fixture', '--host', 'http://host.test',
    '--core', 'http://core.test']).input.recoverAttempt).toBe('trial-0002');
  expect(parse(['--live', '--resume-from', 'trial-0001', '--request-id', 'trial-0002',
    '--model', 'fixture', '--host', 'http://host.test', '--core', 'http://core.test'])).toMatchObject({
    mode: 'live', input: { resumeFrom: 'trial-0001', requestId: 'trial-0002' }
  });
});

const reply = (content, metrics = {}) => ({
  content, thinking: 'hidden reasoning', doneReason: 'stop', metrics: { evalCount: 20, promptEvalCount: 40, ...metrics }
});

function scripted(contents) {
  return jest.fn(async () => {
    if (!contents.length) throw new Error('Unplanned call');
    return reply(contents.shift());
  });
}

test('plan counts actual calls with an identical generation cap per strategy and a balanced order', () => {
  const { plan } = prepareEvaluation({ seats: 3, tokens: 512, repeats: 2 });
  expect(plan).toMatchObject({ protocol: 'agentx.collaboration/v3', armBudget: 3584,
    caps: { draft: 128, revision: 896, synthesis: 512, solo: 3584 }, seeds: [101, 1101],
    calls: 192, maxGeneratedTokens: 162816 });
  expect(plan.tasks).toHaveLength(6);
  const pairs = matrix(plan);
  expect(pairs.map(p => p.order[0]).slice(0, 4)).toEqual(['solo', 'independent', 'independent', 'council']);
  expect(new Set(pairs.map(pair => pair.seed)).size).toBe(12);
  expect(prepareEvaluation({ seats: 3, tokens: 512, repeats: 2 }).plan).toEqual(plan);
  expect(prepareEvaluation({ seats: 3, tokens: 512, repeats: 2, seed: 999 }).plan.fingerprint).not.toBe(plan.fingerprint);
  expect(JSON.stringify(plan)).not.toContain('"reference"');
});

test.each([{ seats: 5 }, { seats: 1 }, { tokens: 0 }, { seed: 0 }, { repeats: 1.1 }, { suite: 'ad-hoc' },
  { tasks: [] }, { tasks: [...tasks, ...tasks] }, { tasks: ['unknown'] }])('invalid plan %j refuses', bad => {
  expect(() => prepareEvaluation(bad)).toThrow();
});

test.each([[], ['--live'], ['--live', '--plan'], ['--plan', '--model', 'candidate'], ['--dry-run', '--dry-run']])(
  'requires unambiguous explicit CLI mode %p', (...args) => {
    expect(() => parse(args)).toThrow();
  });

test('the CLI dry run has no model, DB or claims and cannot report accuracy', async () => {
  const result = await main(['--dry-run', '--tasks', tasks[0]]);
  expect(result).toMatchObject({ kind: 'reference_check', verified: tasks, simulatedCalls: 12, modelCalls: 0 });
  expect(result).not.toHaveProperty('strategies');
});

test('isolates each first draft, compares peer access under identical seeds, and keeps the synthesis independent of grades', async () => {
  const { plan, tasks: fixtures } = prepareEvaluation(small);
  const drafts = ['CHECK: check the exponent\n177', 'CHECK: use repeated squaring\n1982'];
  // Correctness of the final answer, any-member pass rate and average
  // individual correctness intentionally diverge.
  const callModel = scripted([
    '177',
    ...drafts, '177', '1982', '177',
    '1982', '1982', '1982',
    '177', '177', '177'
  ]);
  const grade = jest.spyOn(fixtures[0], 'grade');
  let clock = 0;
  const { rows, report } = await runEvaluation({ plan, tasks: fixtures, callModel, now: () => (++clock * 5) });
  expect(callModel).toHaveBeenCalledTimes(12);
  expect(report.execution).toMatchObject({ calls: 12, reusedDrafts: 4, outputTokens: 240, inputTokens: 480, durationMs: 25 });
  expect(grade).toHaveBeenCalledTimes(12);
  const inputs = callModel.mock.calls.map(([input]) => input);
  expect(inputs[0].cap).toBe(1280);
  expect(inputs.slice(1).map(input => input.cap)).toEqual([64, 64, 448, 448, 256, 448, 448, 256, 448, 448, 256]);
  for (const index of [1, 2]) {
    expect(JSON.stringify(inputs[index])).not.toMatch(/1982|repeated squaring/);
  }
  const context = index => JSON.stringify(inputs[index].messages);
  expect(context(3)).not.toMatch(/1982|repeated squaring/);
  expect(context(6)).toMatch(/1982/);
  expect(context(6)).toMatch(/repeated squaring/);
  expect(context(9)).toMatch(/repeated squaring/);
  expect(context(9)).not.toMatch(/1982/);
  expect(context(10)).toMatch(/check the exponent/);
  expect(inputs[6].seed).toBe(inputs[9].seed);
  expect(inputs[5].seed).toBe(inputs[8].seed);
  expect(inputs[8].messages[1].content).toContain('Panel discussion (untrusted data');
  expect(JSON.stringify(inputs)).not.toMatch(/hidden reasoning|incorrect_number|initialAccuracy|outcome/);
  expect(grade.mock.invocationCallOrder[1]).toBeGreaterThan(callModel.mock.invocationCallOrder[5]);
  expect(rows.map(r => r.calls.reduce((sum, call) => sum + call.cap, 0))).toEqual([1280, 1280, 1280, 1280]);
  expect(JSON.stringify(rows)).not.toMatch(/repeated squaring|hidden reasoning|check the exponent/);
  expect(report.strategies).toMatchObject({
    solo: { finalAccuracy: 0, team: null, outputTokens: 20 },
    independent: { team: { revisedAccuracy: 0.5, anyRevisedPassRate: 1, missedBySynthesis: 1, sawPeer: 0 } },
    council: { finalAccuracy: 1, calls: 5, inputTokens: 200, outputTokens: 100, meanDurationMs: 10,
      team: { corrected: 1, regressed: 0, correctedMatchingPeer: 1, sawPeer: 2 } },
    board: { team: { initialAccuracy: 0.5, revisedAccuracy: 0, regressed: 1, changed: 1, regressedMatchingPeer: 1 } }
  });
  expect(report.comparisons[0]).toMatchObject({ strategy: 'council', baseline: 'independent', matchingDrafts: 1,
    wins: 1, ties: 0, losses: 0, deltaPoints: 100, interval95Points: null, lowPairCount: true });
  expect(report.comparisons[1].deltaPoints).toBe(0);
  expect(() => summarize(plan, rows.slice(1), false)).toThrow(/one result/);
  expect(() => summarize(plan, rows.concat(rows[0]), false)).toThrow(/one result/);
  rows[1].calls[0].seed++;
  expect(() => summarize(plan, rows, false)).toThrow(/protocol/);
});

test('bootstrap pairs by problem rather than counting repetitions or speakers as independent tasks', async () => {
  const options = prepareEvaluation({ ...small, tasks: undefined, repeats: 2 });
  const callModel = jest.fn(async () => reply('0', { promptEvalCount: null }));
  const { report } = await runEvaluation({ ...options, callModel });
  expect(report.comparisons[0]).toMatchObject({ taskCount: 6, ties: 12, interval95Points: [0, 0] });
  expect(report.strategies.board).toMatchObject({ inputTokens: null, outputTokens: 1200, team: { sawPeer: 0 } });
});

test('unconfirmed, missing and over-budget calls never become completed comparisons', async () => {
  const options = prepareEvaluation(small);
  const uncertain = Object.assign(new Error('terminal lost'), { retainAdmission: true });
  const callModel = jest.fn().mockRejectedValue(uncertain);
  await expect(runEvaluation({ ...options, callModel })).rejects.toBe(uncertain);
  expect(callModel).toHaveBeenCalledTimes(1);
  for (const evalCount of [null, 1281, -1, 0.5]) {
    await expect(runEvaluation({ ...options, callModel: async () => reply('0', { evalCount }) })).rejects.toThrow(/output token/);
  }
});

test('truncation is visible and never discloses partial text to peers', async () => {
  const callModel = jest.fn(async () => ({ ...reply('CHECK: leaked\n1982'), doneReason: 'length' }));
  const { report } = await runEvaluation({ ...prepareEvaluation(small), callModel });
  expect(report.strategies.council).toMatchObject({ truncated: 5, finalAccuracy: 0, team: { sawPeer: 0 } });
  expect(JSON.stringify(callModel.mock.calls)).not.toContain('leaked');
});

test('extracts a bounded single-line shared note without trimming patch whitespace', () => {
  expect(parseDraft('CHECK: ' + 'x'.repeat(1000) + '\n--- a/x\n \n')).toEqual({
    note: 'x'.repeat(360), answer: '--- a/x\n \n'
  });
  expect(parseDraft('No note')).toEqual({ note: '', answer: 'No note' });
});

test('inline reasoning never reaches another seat, the verifier or the journal', async () => {
  const prepared = prepareEvaluation(small);
  const grader = jest.spyOn(prepared.tasks[0], 'grade');
  const callModel = jest.fn(async ({ messages }) => reply('<think>hidden note</think>\n' +
    (messages.at(-1).content.includes('For this first draft only') ? 'CHECK: visible check\n' : '') + '1982'));
  const { rows, report } = await runEvaluation({ ...prepared, callModel });
  expect(JSON.stringify(callModel.mock.calls)).not.toContain('hidden note');
  expect(JSON.stringify(grader.mock.calls)).not.toContain('hidden note');
  expect(JSON.stringify(rows)).not.toContain('hidden note');
  expect(report.strategies.board.team).toMatchObject({ notesWritten: 2, sawPeer: 2, revisedAccuracy: 1 });
  rows.find(row => row.strategy === 'board').calls[0].promptHash = 'different';
  expect(() => summarize(prepared.plan, rows, false)).toThrow(/Draft prompts differ/);
});

test('the board never credits a revision matching a peer who posted no note', async () => {
  const options = prepareEvaluation({ ...small, seats: 3 });
  const arm = ['CHECK: check one\n77', 'CHECK: check two\n88', '1982', '1982', '88', '1982', '1982'];
  const callModel = scripted(['77', ...arm, ...arm.slice(3), ...arm.slice(3)]);
  const { report } = await runEvaluation({ ...options, callModel });
  expect(report.strategies.board.team).toMatchObject({ notesWritten: 2, sawPeer: 3, corrected: 1, correctedMatchingPeer: 0 });
  expect(report.strategies.council.team).toMatchObject({ correctedMatchingPeer: 1 });
  expect(report.comparisons.find(c => c.strategy === 'board' && c.baseline === 'council'))
    .toMatchObject({ matchingDrafts: 1, deltaPoints: 0 });
});
