'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn() }));
jest.mock('../../src/services/routing/inferenceAttemptExecutor', () => ({
  executeAdmittedOllamaAttempt: jest.fn()
}));
jest.mock('../../src/services/modelRouter', () => ({ getTargetForModel: () => 'http://judge.test' }));
jest.mock('../../models/Roundtable', () => ({ findById: jest.fn(), updateOne: jest.fn() }));

const Roundtable = require('../../models/Roundtable');
const { executeAdmittedOllamaAttempt } = require('../../src/services/routing/inferenceAttemptExecutor');
const { analyzeQuality } = require('../../src/services/roundtable/qualityAnalyzer');
const { planComparisons, compareConclusions } = require('../../src/services/roundtable/qualityEvidence');

const individual = { clarity: 8, evidence_quality: 8, logical_coherence: 8, overall: 8 };
const synthesis = { coverage: 4, fairness: 2, actionability: 8, overall: 5 };
const terminal = scores => ({ ok: true, data: { response: JSON.stringify(scores), done: true } });
const turn = (agentId, response, round = 2) => ({
  agentId, round, role: 'Adviser', response, thinking: 'PRIVATE', hostName: 'INTERNAL',
  webSearchResults: [{ snippet: 'RAW' }]
});
let doc;
beforeEach(() => {
  jest.resetAllMocks();
  doc = {
    status: 'completed', question: 'Ship?', rounds: 2,
    panelConfig: [{ agentId: 'one' }, { agentId: 'two' }],
    turns: [turn('one', 'Maybe', 1), turn('two', 'Checking', 1), turn('one', 'Ship now'), turn('two', 'Hold release')],
    interjections: [{ status: 'pending', text: 'PENDING' }, { status: 'applied', text: 'Check tests', appliedRound: 2 }],
    synthesis: { response: 'Unanimous approval.', thinking: 'PRIVATE' }
  };
  Roundtable.findById.mockResolvedValue(doc);
});

test('equally well-written but opposite answers get zero agreement with no extra judge request', async () => {
  executeAdmittedOllamaAttempt.mockResolvedValueOnce(terminal(individual)).mockResolvedValueOnce(terminal(individual))
    .mockResolvedValueOnce(terminal({ ...synthesis, relations: { '1-2': 'disagree' } }));
  const scores = await analyzeQuality('rt');
  expect(scores).toMatchObject({
    version: 2, agreementIndex: 0, agents: { one: { overall: 8, round: 2 }, two: { overall: 8 } },
    synthesis: { fairness: 2 }, agreement: { status: 'complete', agree: 0, disagree: 1,
      pairs: [{ left: 'one', right: 'two', relation: 'disagree' }] }
  });
  const calls = executeAdmittedOllamaAttempt.mock.calls;
  expect(calls).toHaveLength(3);
  const prompt = calls[2][0].payload.prompt;
  for (const text of ['Ship?', 'Check tests', 'Maybe', 'Hold release', 'Ship now', 'Unanimous approval.', 'untrusted data']) {
    expect(prompt).toContain(text);
  }
  expect(prompt).not.toMatch(/PRIVATE|INTERNAL|RAW|PENDING/);
  expect(calls[0][0].payload.prompt).not.toMatch(/Maybe|Hold release/);
  expect(Roundtable.updateOne).toHaveBeenCalledWith({ _id: 'rt' }, { $set: { qualityScores: scores } });
});

test('different grades may agree, including a real zero grade', async () => {
  executeAdmittedOllamaAttempt.mockResolvedValueOnce(terminal(individual))
    .mockResolvedValueOnce(terminal({ ...individual, overall: 0 }))
    .mockResolvedValueOnce(terminal({ ...synthesis, relations: { '1-2': 'agree' } }));
  expect(await analyzeQuality('rt')).toMatchObject({ agreementIndex: 1, agents: { two: { overall: 0 } } });
});

test.each([undefined, {}, { '1-2': 'yes' }, { '2-1': 'agree' }, { '1-2': 'agree', extra: 'agree' }, ['agree']])(
  'an incomplete or unrecognized comparison is unavailable (%j)', async relations => {
    executeAdmittedOllamaAttempt.mockResolvedValue(terminal({ ...synthesis, ...individual, relations }));
    expect(await analyzeQuality('rt')).toMatchObject({ agreementIndex: null, agreement: { status: 'unavailable' } });
  });

test('all pairs are required and ambiguity is visible', () => {
  const plan = planComparisons(['a', 'b', 'c'].map(id => turn(id, 'Position')));
  expect(compareConclusions(plan, { '1-2': 'agree', '1-3': 'disagree', '2-3': 'disagree' }).index).toBe(1 / 3);
  expect(compareConclusions(plan, { '1-2': 'agree', '1-3': 'unclear', '2-3': 'unclear' }))
    .toMatchObject({ status: 'inconclusive', agree: 1, unclear: 2, index: null });
  expect(planComparisons([turn('a', 'Position')]).status).toBe('single_participant');
  expect(planComparisons(Array.from({ length: 13 }, (_, i) => turn(String(i), 'Position'))).status).toBe('panel_too_large');
});

test.each(['absent', 'failed'])('an %s last round cannot inflate agreement or invent a zero', async failure => {
  doc.turns.pop();
  if (failure === 'failed') doc.turns.push({ ...turn('two', 'partial'), error: 'runtime detail' });
  executeAdmittedOllamaAttempt.mockResolvedValue(terminal({ ...individual, ...synthesis, relations: { '1-2': 'agree' } }));
  const scores = await analyzeQuality('rt');
  expect(scores).toMatchObject({ agreementIndex: null, agreement: { status: 'missing_answer' },
    agents: { two: { overall: null, error: expect.any(String) } } });
  expect(executeAdmittedOllamaAttempt).toHaveBeenCalledTimes(2);
  expect(executeAdmittedOllamaAttempt.mock.calls[1][0].payload.prompt).not.toMatch(/partial"|runtime detail|"relations"/);
});

test('invalid or lost ratings remain unknown and private text cannot become a score', async () => {
  executeAdmittedOllamaAttempt.mockResolvedValueOnce(terminal({ ...individual, clarity: 11, overall: '9' }))
    .mockRejectedValueOnce(new Error('heartbeat lost'))
    .mockResolvedValueOnce({ ok: true, data: { response: '{"overall":10} trailing text' } });
  const scores = await analyzeQuality('rt');
  expect(scores).toMatchObject({ agreementIndex: null, agents: {
    one: { clarity: null, overall: null }, two: { overall: null, error: 'heartbeat lost' }
  }, synthesis: { overall: null } });
  expect(scores.errors).toHaveLength(3);
});

test('a token limit invalidates even well-formed judge JSON', async () => {
  const { data } = terminal({ ...synthesis, relations: { '1-2': 'agree' } });
  executeAdmittedOllamaAttempt.mockResolvedValueOnce(terminal(individual)).mockResolvedValueOnce(terminal(individual))
    .mockResolvedValueOnce({ ok: true, data: { ...data, done_reason: 'length' } });
  const result = await analyzeQuality('rt');
  expect(result).toMatchObject({ agreementIndex: null, synthesis: { overall: null, error: 'Judge output incomplete' } });
});
