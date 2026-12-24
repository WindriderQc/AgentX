/* Regression: the real service must keep score, speed and attempts on one scope. */
const mongoose = require('mongoose');
const { SCORER_VERSION } = require('../../src/services/scoring/scorerVersion');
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
  scorer_version: SCORER_VERSION, quality_cohort_fingerprint: 'common', prompt_fingerprint: fingerprint,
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

test('numeric revisions count scored results only in their original series', async () => {
  const revised = { numeric_scorer_version: '2.24.0', quality_score: 10, scoring_method: 'deterministic' };
  await BenchmarkResult.collection.insertMany([
    row(revised), row(revised), row({ quality_score: 4 }),
    row({ ...revised, excluded_from_leaderboard: true }),
    row({ ...revised, prompt_fingerprint: 'old-content' }),
    row({ model: 'model-b' }), row({ quality_cohort_fingerprint: 'other' })
  ]);
  const options = { axis: 'quality', includeCloud: false };
  const { series } = await service.getGeneralistLeaderboard({ ...options, series: 'all' });
  const common = series.find(s => s.qualityCohortFingerprint === 'common').groups;
  const revisedGroup = common.find(g => g.model === 'model-a');
  expect(revisedGroup.headline).toMatchObject({
    totalTests: 3, scorerVersions: { [SCORER_VERSION]: 3 }, numericScoreRevisions: { '2.24.0': 2 },
    performance: { score: { mean: 8 } }, catalogProgress: { covered: 1 }
  });
  expect(revisedGroup.comparable).toBe(true);
  expect(revisedGroup.history[0]).not.toHaveProperty('numericScoreRevisions');
  expect(common.find(g => g.model === 'model-b').headline).not.toHaveProperty('numericScoreRevisions');
  expect(series.find(s => s.qualityCohortFingerprint === 'other').groups[0].headline)
    .not.toHaveProperty('numericScoreRevisions');
  const selected = await service.getGeneralistLeaderboard(options);
  expect(selected.groups.find(g => g.model === 'model-a').headline.numericScoreRevisions).toEqual({ '2.24.0': 2 });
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

test.each(['openclaw', 'hermes'])('an isolated %s subscription needs matching effort on every measured answer', async source => {
  const adapter = { name: source + '-subscription', version: '1' };
  const harness = source === 'hermes' ? { name: source } : undefined;
  const api = { name: source === 'hermes' ? 'hermes-codex-responses' : 'openclaw-model-sdk' };
  const target = { executionKind: 'harness', mode: 'isolated_model', tier: 'free_cloud', billing: 'included',
    adapter, api, harness, available: true, catalogFingerprint: '1'.repeat(64), fingerprint: '2'.repeat(64) };
  const execution = { source, mode: 'model', modelCalls: 1, toolsExecuted: 0,
    targetFingerprint: target.catalogFingerprint, reasoningEffort: 'low', outputLimitMode: 'verified-usage',
    providerMaxOutputTokens: 128000 };
  const receipt = { schema: 'agentx.worker-receipt/v1', identity: { adapter, harness, api }, executionProfile: 'portable',
    result: { contractSatisfied: true }, finalState: 'succeeded', usage: { outputTokens: 200 },
    fingerprint: '3'.repeat(64), execution };
  const settings = { sampling_profile: 'production', think: true, think_mode: 'on', num_predict: 16384 };
  const make = (model, overrides = {}) => row({ model, host: 'harness:' + source,
    execution_settings: settings, execution_target: target, execution_receipt: receipt, ...overrides });
  const unverified = { execution_receipt: { ...receipt, execution: { source } } };
  const other = source === 'hermes' ? 'openclaw' : 'hermes';
  await BenchmarkResult.collection.insertMany([
    make('observed'), make('older-broker', unverified),
    make('other-adapter', { execution_target: { ...target, adapter: { name: 'openclaw-model' } } }),
    make('source-drift', { execution_receipt: { ...receipt, execution: { ...execution, source: other } } }),
    make('mixed-target', { execution_target: { ...target, harness: { name: other } } }),
    make('paid', { execution_target: { ...target, tier: 'paid_cloud', billing: 'paid' } }),
    make('drift', { execution_target: { ...target, catalogFingerprint: '4'.repeat(64) } }),
    make('conflict', { execution_settings: { ...settings, think: false, think_mode: 'off' } }),
    make('over-budget', { execution_receipt: { ...receipt, usage: { outputTokens: 16385 } } }),
    make('lower-cap', { execution_receipt: { ...receipt, execution: { ...execution, providerMaxOutputTokens: 4096 } } }),
    make('mixed-evidence'), make('mixed-evidence', unverified)
  ]);
  const options = { series: 'all', axis: 'quality', includeCloud: true };
  const { series } = await service.getGeneralistLeaderboard(options);
  const models = mode => series.find(s => s.reasoningMode === mode)?.groups.map(g => g.model).sort();
  expect(models('on')).toEqual(['observed']);
  expect(models('unknown')).toEqual([
    'conflict', 'drift', 'lower-cap', 'mixed-evidence', 'mixed-target', 'older-broker', 'other-adapter', 'over-budget', 'paid', 'source-drift'
  ]);
  const verified = await service.getGeneralistLeaderboard({ ...options, reasoningMode: 'on' });
  expect(verified.series[0].groups[0].headline).toMatchObject({
    model: 'observed', reasoningMode: 'on', harnessEvidence: { rankable: true }
  });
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

function exhausted(overrides = {}) {
  const { EXECUTION_REVIEW_REASONS: reasons } = require('../../src/services/benchmark/executionReview');
  return row({
    response: '', tokens: 2048, quality_score: null, composite_score: null, scorer_version: null,
    needs_review: true, excluded_from_leaderboard: true, scoring_method: 'response_contract_failed',
    review_reason: [reasons.thinkingOnly, reasons.thinkingBudgetExhausted].join('; '),
    execution_target: { executionKind: 'ollama', tier: 'local' },
    execution_settings: { num_ctx: 8192, num_predict: 2048, think: true, think_mode: 'explicit_thinking', rankable_mode: true },
    truncation: { thinking_only_response: true, thinking_present: true, thinking_budget_exhausted: true,
      response_tokens: 2048, response_limit: 2048, done_reason: 'length', response_truncated: true,
      hidden_response_cap: false, visible_response_budget: true, input_truncated: false, visible_response_chars: 0 },
    ...overrides
  });
}

test('a proven empty budget exhaustion costs zero on quality and closes the gap without creating a grade', async () => {
  const prompt = await BenchmarkPrompt.create({ name: 'other', category: 'math', level: 1,
    prompt: 'What is 3 + 2?', expected_answer: '5' });
  const missing = { prompt_name: prompt.name, prompt_fingerprint: buildPromptFingerprint(prompt.toObject()) };
  const mode = { execution_settings: exhausted().execution_settings };
  await BenchmarkResult.collection.insertMany([
    row(mode), exhausted(missing), row({ ...mode, model: 'competitor', quality_score: 6 }),
    exhausted({ ...missing, model: 'only-failures' }),
  ]);
  for (const series of ['all', undefined]) {
    const result = await service.getGeneralistLeaderboard({ axis: 'quality', series });
    const groups = series ? result.series.flatMap(s => s.groups) : result.groups;
    const entry = groups.find(g => g.model === 'model-a');
    expect(entry.headline).toMatchObject({
      budgetFailures: 1, totalTests: 2, weightedSum: 40, promptCoverage: { covered: 2 },
      executionBudget: { output: 2048, context: 8192 },
      catalogProgress: { covered: 2, graded: 1, budgetOnly: 1, total: 2, missing: 0, canComplete: false }, attempts: { attempts: 2, evaluated: 1 },
      performance: { rows: 1 }, scorerVersions: { [SCORER_VERSION]: 1 }
    });
    expect(entry.rank).toBe(2);
    if (series) expect(groups.find(g => g.model === 'only-failures')).toMatchObject({
      comparable: false, headline: { executionBudget: { output: 2048, context: 8192 } }
    });
  }
  const { series } = await service.getGeneralistLeaderboard({ axis: 'composite', includeCloud: false, series: 'all' });
  expect(series.flatMap(s => s.groups).find(g => g.model === 'model-a').headline)
    .toMatchObject({
      totalTests: 1, budgetFailures: 0, weightedSum: 80,
      catalogProgress: { covered: 2, graded: 1, budgetOnly: 1, missing: 0 }
    });
  expect(await BenchmarkResult.countDocuments({ excluded_from_leaderboard: true, quality_score: null })).toBe(2);
});

test('repeated budget failures count once, and a stored grade wins for the same prompt', async () => {
  const mode = { execution_settings: exhausted().execution_settings };
  const second = (await BenchmarkPrompt.create({ name: 'second', category: 'math', level: 3,
    prompt: 'A different exercise.' })).toObject();
  const fields = { prompt_name: second.name, prompt_level: second.level, prompt_fingerprint: buildPromptFingerprint(second) };
  await BenchmarkResult.collection.insertMany([
    row(mode), exhausted(), exhausted(fields), exhausted(fields),
    row({ ...fields, ...mode, model: 'other' }), row({ ...fields, ...mode, host: 'other' }),
    row({ ...fields, execution_settings: { think: false }, quality_cohort_fingerprint: 'direct' })
  ]);
  const load = async () => {
    const { series } = await service.getGeneralistLeaderboard({ axis: 'quality', series: 'all' });
    return series.flatMap(s => s.groups).find(g => g.model === 'model-a' && g.host === HOST &&
        g.headline.qualityCohortFingerprint === 'common').headline.catalogProgress;
  };
  expect(await load()).toMatchObject({ covered: 2, graded: 1, budgetOnly: 1, total: 2, missing: 0 });
  await BenchmarkResult.collection.insertOne(row({ ...fields, ...mode, quality_score: 0 }));
  expect(await load()).toMatchObject({ covered: 2, graded: 2, budgetOnly: 0, total: 2, missing: 0 });
});

test('the penalty cannot admit diagnostics, infrastructure errors, other exclusions or incomplete cap evidence', async () => {
  const { truncation, execution_settings, review_reason } = exhausted();
  const exclusions = [
    { success: false }, { infra_error: true }, { quality_score: 7 }, { response: 'still visible' },
    { prompt_fingerprint: 'retired' }, { tokens: 2000 }, { scoring_method: 'authority_invalidated' },
    { review_reason: review_reason + '; separate exclusion' }, { execution_target: { executionKind: 'harness' } },
    { execution_settings: { ...execution_settings, rankable_mode: false } },
    { execution_settings: { ...execution_settings, num_predict: 4096 } },
    ...[{ input_truncated: true }, { hidden_response_cap: true }, { done_reason: 'stop' },
      { response_tokens: 100 }, { thinking_only_response: false }, { visible_response_budget: false }]
      .map(change => ({ truncation: { ...truncation, ...change } }))
  ];
  const other = (await BenchmarkPrompt.create({ name: 'other', category: 'math', level: 1,
    prompt: 'A different exercise.' })).toObject();
  await BenchmarkResult.collection.insertMany([row(), ...exclusions.map(change => exhausted({
    prompt_name: other.name, prompt_fingerprint: buildPromptFingerprint(other), ...change
  }))]);
  const result = await service.getGeneralistLeaderboard({ axis: 'quality', series: 'all' });
  expect(result.series.flatMap(s => s.groups).find(g => g.comparable).headline)
    .toMatchObject({ weightedSum: 80, totalTests: 1, budgetFailures: 0,
      catalogProgress: { covered: 1, graded: 1, budgetOnly: 0, total: 2, missing: 1 } });
});

test('a charged thinking failure keeps an adaptive protocol mixed across level filters', async () => {
  const mode = { execution_settings: { think: false, think_mode: 'best_qualified' } };
  const advanced = await BenchmarkPrompt.create({ name: 'advanced', category: 'math', level: 5,
    prompt: 'What is 27 squared?', expected_answer: '729' });
  await BenchmarkResult.collection.insertMany([
    row(mode), exhausted({ prompt_name: advanced.name, prompt_level: 5,
      prompt_fingerprint: buildPromptFingerprint(advanced.toObject()),
      execution_settings: { ...exhausted().execution_settings, think_mode: 'best_qualified' } })
  ]);
  for (const challengeScope of ['all', 'foundation']) {
    const { series } = await service.getGeneralistLeaderboard({ axis: 'quality', challengeScope, series: 'all' });
    expect(series).toHaveLength(1);
    expect(series[0].reasoningMode).toBe('mixed');
    expect(series[0].groups[0].headline.budgetFailures).toBe(challengeScope === 'all' ? 1 : 0);
  }
});

test('paired quality comparisons and uncertainty use the same failed attempts as the score', async () => {
  const prompts = await BenchmarkPrompt.insertMany(Array.from({ length: 32 }, (_, i) => ({
    name: 'question-' + i, category: 'math', level: 1, prompt: 'Double ' + i, expected_answer: String(i * 2)
  })));
  const mode = { execution_settings: exhausted().execution_settings };
  const values = prompts.flatMap((p, i) => {
    const question = { prompt_name: p.name, prompt_fingerprint: buildPromptFingerprint(p.toObject()) };
    return [i ? row({ ...mode, ...question }) : exhausted(question), row({ ...mode, ...question, model: 'second' })];
  });
  await BenchmarkResult.collection.insertMany(values);
  const result = await service.getGeneralistLeaderboard({ axis: 'quality', series: 'all' });
  const [leader, peer] = result.series[0].groups;
  expect(leader.headline.budgetFailures).toBe(0);
  expect(peer.headline).toMatchObject({
    budgetFailures: 1, totalTests: 32, weightedSum: 77.5,
    confidenceSampleSize: 32, pairedComparison: { prompts: 32, losses: 1, wins: 0, sameSeries: true }
  });
});

test('the current board replaces one old grade across every ranking query and leaves generation receipts alone', async () => {
  const replay = require('../../src/services/benchmark/currentReplays');
  const source = row({ _id: new mongoose.Types.ObjectId(), scorer_version: '2.23.0', quality_score: 1,
    quality_cohort_fingerprint: 'old', execution_settings: { think_mode: 'off', think: false, num_ctx: 4096 } });
  await BenchmarkResult.collection.insertMany([source, row({ ...source, _id: new mongoose.Types.ObjectId(), quality_score: 9 }),
    row({ model: 'unversioned', scorer_version: null }), row({ model: 'native' })]);
  const replacement = { quality_score: 7, scorer_version: SCORER_VERSION, quality_cohort_fingerprint: 'regraded' };
  const spy = jest.spyOn(replay, 'currentReplays').mockResolvedValue([{ id: source._id, fields: replacement }]);
  const options = { series: 'all', axis: 'quality', includeCloud: false };
  const groups = board => board.series.flatMap(s => s.groups);
  try {
    const [current, ledger] = await Promise.all([
      service.getGeneralistLeaderboard(options),
      service.getGeneralistLeaderboard({ ...options, evidence: 'generations' })
    ]);
    expect(current.scorerVersion).toBe(SCORER_VERSION);
    expect(groups(current).map(g => g.model).sort()).toEqual(['model-a', 'native']);
    const entry = groups(current).find(g => g.model === source.model).headline;
    expect(entry).toMatchObject({ totalTests: 1, qualityCohortFingerprint: 'regraded', reasoningMode: 'off',
      catalogProgress: { graded: 1, covered: 1, canComplete: false }, attempts: { attempts: 1 },
      scorerVersions: { [SCORER_VERSION]: 1 }, performance: { score: { mean: 7 }, rows: 1 },
      rankingCells: [{ sum: 7, covered: 1 }] });
    expect(groups(ledger).find(g => g.model === source.model).headline).toMatchObject({
      qualityCohortFingerprint: 'old', totalTests: 2, performance: { score: { mean: 5 } }
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const selected = await service.getGeneralistLeaderboard({ axis: 'quality', reasoningMode: 'off' });
    expect(selected.selectedQualityCohortFingerprint).not.toBe('old');
    expect(await BenchmarkResult.findById(source._id).lean()).toMatchObject({ quality_score: 1, scorer_version: '2.23.0' });
  } finally {
    spy.mockRestore();
  }
});

test('failed attention removes machine grades only and leaves immutable generation evidence visible', async () => {
  const failed = { attention_check: { passed: false } };
  await BenchmarkResult.collection.insertMany([
    row({ ...failed, model: 'bad-high', quality_score: 10 }),
    row({ ...failed, model: 'bad-low', quality_score: 0 }),
    row({ ...failed, model: 'approved', quality_score: 5, human_score: 5, human_review_status: 'approved' }),
    row({ ...failed, model: 'manual-zero', quality_score: 0, human_score: 0, judge_quality_score: 10, human_review_status: 'overridden' }),
    row({ ...failed, model: 'rejected', human_review_status: 'rejected', excluded_from_leaderboard: true }),
    row({ model: 'review-only', needs_review: true }),
    row({ model: 'passed', attention_check: { passed: true }, needs_review: true })
  ]);
  const options = { series: 'all', axis: 'quality', includeCloud: false };
  const groups = board => board.series.flatMap(s => s.groups);
  const [current, ledger] = await Promise.all([service.getGeneralistLeaderboard(options),
    service.getGeneralistLeaderboard({ ...options, evidence: 'generations' })]);
  expect(groups(current).map(g => g.model).sort()).toEqual(['approved', 'manual-zero', 'passed', 'review-only']);
  expect(groups(current).find(g => g.model === 'manual-zero').headline.performance.score.mean).toBe(0);
  expect(groups(ledger).map(g => g.model)).toEqual(expect.arrayContaining(['bad-low', 'bad-high']));
});

test('native attention repair replaces one verdict, leaves no fallback on revocation and yields to human correction', async () => {
  const replay = require('../../src/services/benchmark/currentReplays');
  const source = row({ _id: new mongoose.Types.ObjectId(), attention_check: { passed: false }, quality_score: 10 });
  await BenchmarkResult.collection.insertMany([source, row({ quality_score: 6 })]);
  const replacement = { id: source._id, fields: { quality_score: 2, attention_check: { passed: true },
    scorer_version: SCORER_VERSION, quality_cohort_fingerprint: 'common' } };
  const spy = jest.spyOn(replay, 'currentReplays').mockResolvedValue([replacement]);
  const options = { series: 'all', axis: 'quality', includeCloud: false };
  const read = async extra => {
    const board = await service.getGeneralistLeaderboard({ ...options, ...extra });
    expect(board.series).toHaveLength(1);
    return board.series[0].groups[0].headline;
  };
  try {
    expect(await read()).toMatchObject({ totalTests: 2, qualityCohortFingerprint: 'common',
      catalogProgress: { covered: 1, graded: 1 }, attempts: { attempts: 2 }, performance: { rows: 2, score: { mean: 4 } } });
    expect(await read({ evidence: 'generations' })).toMatchObject({ totalTests: 2, performance: { score: { mean: 8 } } });
    spy.mockResolvedValueOnce([]);
    expect(await read()).toMatchObject({ totalTests: 1, attempts: { attempts: 1 }, performance: { rows: 1, score: { mean: 6 } } });
    expect(await BenchmarkResult.findById(source._id).lean()).toMatchObject({ quality_score: 10, attention_check: { passed: false } });
    await BenchmarkResult.collection.updateOne({ _id: source._id }, { $set: {
      human_score: 0, quality_score: 0, human_review_status: 'overridden', judge_quality_score: 10
    } });
    expect(await read()).toMatchObject({ totalTests: 2, performance: { score: { mean: 3 } } });
  } finally {
    spy.mockRestore();
  }
});
