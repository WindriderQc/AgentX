/* Regression: the real service must keep score, speed and attempts on one scope. */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../shared/testing/mongoOptions');

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/services/benchmark/execution', () => ({}));
jest.mock('../../src/services/benchmark/init', () => ({}));
jest.mock('../../src/services/benchmark/judging', () => ({}));
jest.mock('../../src/services/benchmark/efficiencyMap', () => ({}));
jest.mock('../../src/helpers/ollamaHostConfig', () => ({ getConfiguredHosts: () => [] }));
jest.mock('../../src/services/benchmark/modelAvailability', () => ({
  getCurrentHostModelSnapshot: async () => ({}),
  isModelAvailableForRow: ({ model }) => model !== 'unavailable',
  serializeHostModelSnapshot: () => ({})
}));
jest.mock('../../src/services/benchmark/scoringProfile', () => ({ getScoringProfile: async () => ({}) }));
jest.mock('../../src/services/benchmark/judgeQualification', () => ({
  assessLeaderboardRows: async rows => rows.map(() => ({ status: 'unknown', qualified: false }))
}));
jest.mock('../../src/services/probePlacement', () => ({ residencyOf: () => 'gpu' }));

const BenchmarkResult = require('../../models/BenchmarkResult');
const BenchmarkPrompt = require('../../models/BenchmarkPrompt');
const { buildPromptFingerprint } = require('../../../shared/benchmarkTargetContract');
const service = require('../../src/services/benchmark');
const HOST = 'http://test-host.example:11434';
let mongo;
let fingerprint;
const row = (extra = {}) => ({
  model: 'model-a', host: HOST, batch_id: new mongoose.Types.ObjectId(),
  prompt: 'What is 2 + 2?', prompt_name: 'addition', prompt_category: 'math', prompt_level: 1,
  response: '4', success: true, quality_score: 8, composite_score: 80,
  scorer_version: '2.21.0', quality_cohort_fingerprint: 'common', prompt_fingerprint: fingerprint,
  tokens: 100, latency: 5000, tokens_per_sec: 20, judge_model: 'judge-a',
  execution_settings: { num_ctx: 32768 }, timestamp: new Date('2026-09-24T00:00:00Z'), ...extra
});
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), mongoOptions);
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
beforeEach(async () => {
  await Promise.all([BenchmarkResult.deleteMany({}), BenchmarkPrompt.deleteMany({})]);
  const prompt = await BenchmarkPrompt.create({ name: 'addition', category: 'math', level: 1,
    prompt: 'What is 2 + 2?', expected_answer: '4' });
  fingerprint = buildPromptFingerprint(prompt.toObject());
});

test.each([true, false])('cloud=%s keeps historical contexts out of both score and performance', async includeCloud => {
  await BenchmarkResult.collection.insertMany([
    row(), row(), row({ model: 'model-b' }),
    row({ quality_score: null, composite_score: null, success: false }),
    row({ quality_score: null, composite_score: null, success: false, infra_error: true }),
    ...Array.from({ length: 8 }, () => row({ quality_cohort_fingerprint: 'other', quality_score: 10,
      tokens_per_sec: 100, execution_settings: { num_ctx: 196608 }, timestamp: new Date('2026-10-25') })),
    row({ model: 'cloud-only', host: 'harness://test', quality_cohort_fingerprint: 'cloud-history',
      execution_target: { tier: 'paid_cloud' } })
  ]);
  const result = await service.getGeneralistLeaderboard({ axis: 'quality', includeCloud });
  const group = result.groups.find(item => item.model === 'model-a');
  expect(result.selectedQualityCohortFingerprint).toBe('common');
  expect(group.headline).toMatchObject({ totalTests: 2, contextCounts: { 32768: 2 },
    performance: { rows: 2, tokensPerSecTotal: { mean: 20 } },
    attempts: { attempts: 4, infraErrors: 1, successes: 2, successRateDenominator: 3 } });
  expect(group.history).toHaveLength(1);
  expect(group.history[0].performance.rows).toBe(8);
  expect(result.groups.some(item => item.model === 'cloud-only')).toBe(includeCloud);
});

test.each([true, false])('cloud=%s excludes edited prompts from score, speed and attempts together', async includeCloud => {
  await BenchmarkResult.collection.insertMany([
    row(), row({ model: 'model-b' }),
    row({ prompt_fingerprint: 'old-content', quality_score: 10, tokens_per_sec: 100 }),
    row({ prompt_fingerprint: 'old-content', quality_score: null, success: false })
  ]);
  const result = await service.getGeneralistLeaderboard({ axis: 'quality', includeCloud });
  const group = result.groups.find(item => item.model === 'model-a');
  expect(group.headline).toMatchObject({ totalTests: 1, performance: { rows: 1, tokensPerSecTotal: { mean: 20 } },
    attempts: { attempts: 1, successRate: 100 } });
  expect(group.history[0]).toMatchObject({ promptContentStale: true, totalTests: 1 });
  expect(group.history[0].performance).toBeUndefined();
});

test('local-only legacy evidence without a cohort remains unranked', async () => {
  await BenchmarkResult.collection.insertMany([row({ quality_cohort_fingerprint: null })]);
  const result = await service.getGeneralistLeaderboard({ includeCloud: false });
  expect(result.comparison.comparableCount).toBe(0);
  expect(result.groups[0]).toMatchObject({ comparable: false, rank: null });
  expect(result.comparison.rule).not.toContain('pooled');
});

test('all series reuse the original score within each cohort and keep single measurements unranked', async () => {
  const recent = new Date('2026-11-02');
  await BenchmarkResult.collection.insertMany([
    row({ quality_score: 4 }), row({ model: 'model-b', quality_score: 7 }),
    row({ quality_cohort_fingerprint: 'new', quality_score: 10, tokens_per_sec: 91, timestamp: recent }),
    row({ quality_cohort_fingerprint: 'new', quality_score: null, success: false, timestamp: recent }),
    row({ quality_cohort_fingerprint: 'new', prompt_fingerprint: 'edited', quality_score: 3, timestamp: recent }),
    row({ quality_cohort_fingerprint: null, quality_score: 10 })
  ]);
  const options = { axis: 'quality', includeCloud: false };
  const previous = await service.getGeneralistLeaderboard(options);
  const { series } = await service.getGeneralistLeaderboard({ ...options, series: 'all' });
  expect(series).toHaveLength(3);
  expect(series[0]).toMatchObject({ qualityCohortFingerprint: 'new', latestTimestamp: recent.toISOString(),
    comparison: { singleContender: true, comparableCount: 1, promptSet: { boardPrompts: 1, perPrompt: true } } });
  expect(series[0].groups[0]).toMatchObject({ model: 'model-a', comparable: true, rank: null, headline: {
    totalTests: 1, weightedSum: 100, promptCoverage: { covered: 1 }, performance: { rows: 1, tokensPerSecTotal: { mean: 91 } },
    attempts: { attempts: 2 } }, history: [{ promptContentStale: true, generalistScore: null }] });
  const shared = series.find(item => item.qualityCohortFingerprint === 'common');
  expect(shared.comparison).toMatchObject({ singleContender: false, comparableCount: 2, authoritativeCount: 0 });
  expect(shared.groups.map(g => [g.model, g.rank, g.headline.generalistScore])).toEqual(
    previous.groups.filter(g => g.comparable).map(g => [g.model, g.rank, g.headline.generalistScore]));
  expect(shared.groups[1].headline.promptCoverage).toMatchObject({ covered: 1, sharedWithLeader: 1 });
  expect(series.find(item => !item.qualityCohortFingerprint).groups[0]).toMatchObject({
    rank: null, comparable: false, headline: { generalistScore: null, totalTests: 1 }
  });
});

test('all series honor the filtered view and distinguish catalog-wide legacy cohorts from stale prompts', async () => {
  await BenchmarkResult.collection.insertMany([
    row({ quality_cohort_fingerprint: 'legacy-catalog', prompt_fingerprint: null, prompt_level: 5 }),
    row({ quality_cohort_fingerprint: 'stale', prompt_fingerprint: 'no-longer-catalogued', prompt_level: 5 }),
    row({ quality_cohort_fingerprint: 'foundation-only' }),
    row({ quality_cohort_fingerprint: 'cloud', prompt_level: 5, execution_target: { tier: 'paid_cloud' } })
  ]);
  const options = { series: 'all', axis: 'quality', includeCloud: false, challengeScope: 'advanced' };
  const { series } = await service.getGeneralistLeaderboard(options);
  expect(series.map(item => item.qualityCohortFingerprint).sort()).toEqual(['legacy-catalog', 'stale']);
  expect(series.find(item => item.qualityCohortFingerprint === 'legacy-catalog')).toMatchObject({
    comparison: { singleContender: true, promptSet: { perPrompt: false } },
    groups: [{ rank: null, comparable: true, headline: { weightedSum: 80 } }]
  });
  expect(series.find(item => item.qualityCohortFingerprint === 'stale')).toMatchObject({
    comparison: { comparableCount: 0 }, groups: [{ rank: null, comparable: false, headline: { promptContentStale: true } }]
  });
});

test('all series preserve attempts without an axis score and do not duplicate scored entries', async () => {
  const fixture = (model, extra) => row({ model, quality_score: null, composite_score: null, ...extra });
  await BenchmarkResult.collection.insertMany([
    fixture('scored', { quality_score: 8, deterministic_score: 6 }),
    fixture('scored', { success: false, quality_score: 10, deterministic_score: 10 }),
    fixture('failed', { success: false, infra_error: true, deterministic_score: 8, prompt_fingerprint: null }),
    fixture('failed', { success: false, prompt_fingerprint: null }),
    fixture('pending', { scoring_method: 'pending', quality_cohort_fingerprint: null }),
    fixture('unavailable', { success: false }),
    fixture('cloud-pending', { scoring_method: 'pending', execution_target: { tier: 'paid_cloud' } }),
    fixture('excluded', { excluded_from_leaderboard: true, deterministic_score: 9 }),
    fixture('other-axis', { quality_score: 9 }),
    fixture('unscored', {}),
    fixture('mixed', { success: false }),
    fixture('mixed', { scoring_method: 'pending' }),
    fixture('unknown-contract', { deterministic_score: 3, quality_cohort_fingerprint: null })
  ]);
  const options = { series: 'all', axis: 'deterministic', includeCloud: false };
  const result = await service.getGeneralistLeaderboard(options);
  const groups = new Map(result.series.flatMap(item => item.groups).map(group => [group.model, group]));
  expect([...groups.keys()].sort()).toEqual(['scored', 'failed', 'pending', 'excluded', 'other-axis',
    'unscored', 'mixed', 'unknown-contract', 'unavailable'].sort());
  expect(groups.get('scored')).toMatchObject({ rank: null, comparable: true, history: [], headline: {
    totalTests: 1, weightedSum: 60, attempts: { attempts: 2, executionFailures: 1 }
  } });
  for (const [model, filterReason, totalTests] of [
    ['failed', 'failed_attempts', 2], ['pending', 'pending_score', 1], ['excluded', 'excluded_results', 1],
    ['other-axis', 'axis_score_missing', 1], ['unscored', 'unscored_results', 1],
    ['mixed', 'no_eligible_score', 2], ['unknown-contract', 'missing_quality_cohort', 1]
  ]) {
    expect(groups.get(model)).toMatchObject({ rank: null, comparable: false, history: [],
      headline: { generalistScore: null, filterReason, totalTests, attempts: { attempts: totalTests } } });
  }
  expect(groups.get('mixed').headline.observationReasons).toEqual({ failed_attempts: 1, pending_score: 1 });
  expect(groups.get('failed').headline.attempts).toMatchObject({ infraErrors: 1, executionFailures: 1 });
  expect(result.includeUnavailableModels).toBe(true);
  expect(groups.get('unavailable').headline.host_available).toBe(false);
  const installed = await service.getGeneralistLeaderboard({ ...options, includeUnavailableModels: false });
  expect(installed.series.flatMap(item => item.groups).some(g => g.model === 'unavailable')).toBe(false);
  const original = await service.getGeneralistLeaderboard({ axis: 'deterministic', includeCloud: false });
  expect(original.groups.some(group => group.model === 'pending')).toBe(false);
});


test('a persisted execution outage contributes coverage but no score, including in the all-series view', async () => {
  const prompt = await BenchmarkPrompt.create({ name: 'coding', prompt: 'Synthetic code task', category: 'coding', level: 1 });
  await BenchmarkPrompt.create({ name: 'creative', prompt: 'Untested writing task', category: 'creative', level: 1 });
  const outage = row({ prompt_name: 'coding', prompt_category: 'coding', prompt_fingerprint: buildPromptFingerprint(prompt.toObject()),
    success: false, scoring_method: 'exec_failed', quality_score: null, composite_score: null,
    infra_error: true, error_type: 'infra', needs_review: true, excluded_from_leaderboard: true });
  await BenchmarkResult.collection.insertMany([row(), outage]);
  for (const series of ['all', 'selected']) {
    const result = await service.getGeneralistLeaderboard({ series, axis: 'quality' });
    const [group] = series === 'all' ? result.series[0].groups : result.groups;
    expect(group.headline).toMatchObject({
      totalTests: 1, attempts: { attempts: 2, generated: 1, evaluated: 1, infraErrors: 1, successRate: 100 },
      categoryEvidence: { math: 'scored', coding: 'attempted_unscored', creative: 'untested' },
      categoryAverages: { coding: null }
    });
  }
});

test('one adaptive cohort can expose different rankings without promoting mixed rows through filters', async () => {
  const make = (model, think, rest = {}) => row({
    model, execution_settings: { think_mode: 'best_qualified', think }, ...rest
  });
  const hard = await BenchmarkPrompt.create({
    name: 'addition challenge', category: 'math', level: 5, prompt: 'What is 9+5?', expected_answer: '14'
  });
  const advanced = {
    prompt_name: hard.name, prompt_level: 5, prompt_fingerprint: buildPromptFingerprint(hard.toObject())
  };
  await BenchmarkResult.collection.insertMany([
    make('on-a', true, { ...advanced, quality_score: 8 }),
    make('on-a', false, { ...advanced, quality_score: null, success: false }),
    make('on-b', true, { ...advanced, quality_score: 5 }),
    make('off', false, { ...advanced, quality_score: 10 }),
    make('adaptive', false),
    make('adaptive', true, advanced),
    make('legacy', undefined, { ...advanced, execution_settings: {} }),
    make('native', false, { ...advanced, execution_settings: { think_mode: 'native', think: false } })
  ]);
  const params = { series: 'all', axis: 'quality', challengeScope: 'advanced' };
  const all = await service.getGeneralistLeaderboard(params);
  expect(all.reasoningMode).toBe('all');
  expect(all.series).toHaveLength(4);
  const series = Object.fromEntries(all.series.map(s => [s.reasoningMode, s]));
  expect(series.on.groups.map(g => [g.model, g.rank])).toEqual([['on-a', 1], ['on-b', 2]]);
  expect(series.on.groups[0].headline.attempts.attempts).toBe(2);
  expect(series.off.groups).toMatchObject([{ model: 'off', rank: null }]);
  expect(series.mixed.groups).toMatchObject([{ model: 'adaptive', rank: null }]);
  expect(series.unknown.groups.map(g => g.model).sort()).toEqual(['legacy', 'native']);
  for (const [mode, group] of Object.entries(series)) {
    expect(group.qualityCohortFingerprint).toBe('common');
    for (const item of group.groups) expect(item.headline.reasoningMode).toBe(mode);
    const scoped = await service.getGeneralistLeaderboard({ ...params, reasoningMode: mode });
    expect(scoped.reasoningMode).toBe(mode);
    expect(scoped.series.map(s => s.groups.map(g => [g.model, g.rank]))).toEqual([
      group.groups.map(g => [g.model, g.rank])
    ]);
  }
});

test('literal request modes are resolved only when consistent, and schema defaults cannot establish off', async () => {
  const make = (model, think_mode, think, rest = {}) => row({
    model, execution_settings: { think_mode, think }, ...rest
  });
  const defaults = new BenchmarkResult().toObject().execution_settings;
  expect(defaults).toMatchObject({ think_mode: null, think: false });
  await BenchmarkResult.collection.insertMany([
    make('literal-on', 'on', true), make('literal-off', 'off', false),
    make('contradiction', 'off', true), make('contradiction-2', 'on', false),
    make('legacy-on', null, true), row({ model: 'default', execution_settings: defaults }),
    make('harness', 'off', false, { execution_target: { executionKind: 'harness', tier: 'local' } })
  ]);
  const { series } = await service.getGeneralistLeaderboard({ series: 'all', axis: 'quality' });
  const models = mode => series.find(s => s.reasoningMode === mode)?.groups.map(g => g.model).sort();
  expect(models('on')).toEqual(['legacy-on', 'literal-on']);
  expect(models('off')).toEqual(['literal-off']);
  expect(models('unknown')).toEqual(['contradiction', 'contradiction-2', 'default', 'harness']);
});

test('retired prompt answers retain their own mode without changing the current ranking', async () => {
  const settings = think => ({ think_mode: 'best_qualified', think });
  await BenchmarkResult.collection.insertMany([
    row({ execution_settings: settings(true) }),
    row({ execution_settings: settings(false), prompt_fingerprint: 'retired' }),
    row({ execution_settings: settings(false), prompt_fingerprint: 'retired-2' })
  ]);
  const options = { series: 'all', axis: 'quality' };
  const current = await service.getGeneralistLeaderboard({ ...options, reasoningMode: 'on' });
  expect(current.series).toMatchObject([{ groups: [{ headline: { reasoningMode: 'on', totalTests: 1 }, history: [] }] }]);
  const history = await service.getGeneralistLeaderboard({ ...options, reasoningMode: 'off' });
  expect(history.series).toMatchObject([{ groups: [{ comparable: false, rank: null, headline: {
    reasoningMode: 'off', totalTests: 2, promptContentStale: true, generalistScore: null
  } }] }]);
});
