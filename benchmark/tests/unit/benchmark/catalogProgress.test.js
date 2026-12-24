'use strict';

const mongoose = require('mongoose');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../../shared/testing/mongoOptions');

jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../src/services/benchmark/execution', () => ({}));
jest.mock('../../../src/services/benchmark/init', () => ({}));
jest.mock('../../../src/services/benchmark/judging', () => ({}));
jest.mock('../../../src/services/benchmark/efficiencyMap', () => ({}));
jest.mock('../../../src/helpers/ollamaHostConfig', () => ({ getConfiguredHosts: () => [] }));
jest.mock('../../../src/services/benchmark/modelAvailability', () => ({
    getCurrentHostModelSnapshot: async () => ({}),
    isModelAvailableForRow: () => true,
    serializeHostModelSnapshot: () => ({})
}));
jest.mock('../../../src/services/benchmark/scoringProfile', () => ({ getScoringProfile: async () => ({}) }));
jest.mock('../../../src/services/benchmark/judgeQualification', () => ({
    assessLeaderboardRows: async rows => rows.map(() => ({ status: 'unknown', qualified: false }))
}));
jest.mock('../../../src/services/probePlacement', () => ({ residencyOf: () => 'gpu' }));
jest.mock('../../../src/services/benchmark/catalogCompletion', () => ({ resumableCohorts: jest.fn() }));

const BenchmarkResult = require('../../../models/BenchmarkResult');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
const { resumableCohorts } = require('../../../src/services/benchmark/catalogCompletion');
const { loadCatalogPrompts } = require('../../../src/services/benchmark/promptComparison');
const { catalogProgress, loadCoverageSets } = require('../../../src/services/benchmark/catalogProgress');
const service = require('../../../src/services/benchmark');
const qualification = require('../../../data/benchmark-prompts-focused.json');
const host = 'http://test.example:11434';
const model = 'fixture-a';
const cohort = 'contract-a';
let db, prompts;

function answer(i, overrides = {}) {
    const p = prompts[i];
    return {
        model, host, timestamp: new Date(), batch_id: new mongoose.Types.ObjectId(),
        prompt: p.prompt, prompt_name: p.name, prompt_category: p.category, prompt_level: p.level,
        prompt_fingerprint: buildPromptFingerprint(p), success: true, quality_score: 8,
        quality_cohort_fingerprint: cohort, scorer_version: SCORER_VERSION, ...overrides
    };
}

beforeAll(async () => {
    db = await MongoMemoryServer.create();
    await mongoose.connect(db.getUri(), mongoOptions);
    const general = Array.from({ length: 165 }, (_, i) => ({
        name: 'exercise-' + i, prompt: 'Exercise ' + i, level: i % 5 + 1, category: 'math'
    }));
    prompts = (await BenchmarkPrompt.insertMany([...general, ...qualification])).map(p => p.toObject());
});

afterAll(async () => { await mongoose.disconnect(); await db.stop(); });

beforeEach(async () => {
    await BenchmarkResult.deleteMany({});
    resumableCohorts.mockReset().mockResolvedValue(new Set([cohort]));
});

test('the 64 common questions are a partial catalog and the 101 additional answers complete it', async () => {
    const quick = Array.from({ length: 64 }, (_, i) => answer(i));
    await BenchmarkResult.collection.insertMany([...quick, answer(0), answer(165)]);
    const first = await service.getGeneralistLeaderboard({ axis: 'quality' });
    const partial = {
        covered: 64, graded: 64, budgetOnly: 0, missing: 101, total: 165, canComplete: true,
        version: expect.any(String),
        byLevel: [{ level: null, covered: 64, total: 165, graded: 64, budgetOnly: 0 }]
    };
    expect(first.groups[0].headline).toMatchObject({
        totalTests: 65, catalogProgress: partial,
        promptCoverage: { boardPrompts: 64, covered: 64, missingCount: 0 }
    });
    expect(first.leaderboard[0].catalogProgress).toEqual(partial);
    expect(resumableCohorts).toHaveBeenCalledWith([cohort]);

    await BenchmarkResult.collection.insertMany(Array.from({ length: 101 }, (_, i) => answer(i + 64)));
    const { series } = await service.getGeneralistLeaderboard({ series: 'all' });
    expect(series[0].groups[0].headline.catalogProgress).toEqual({
        covered: 165, graded: 165, budgetOnly: 0, missing: 0, total: 165, canComplete: false,
        version: expect.any(String),
        byLevel: [{ level: null, covered: 165, total: 165, graded: 165, budgetOnly: 0 }]
    });
    expect(resumableCohorts).toHaveBeenCalledTimes(1);
});

test('axis and difficulty affect the displayed score only, and cohorts, models and hosts remain separate', async () => {
    const advanced = (fields = {}) => answer(4, { deterministic_score: 7, ...fields });
    await BenchmarkResult.collection.insertMany([
        advanced(), answer(1), answer(2), advanced({ host: 'http://other.example:11434' }), answer(5, { model: 'fixture-b' }),
        advanced({ model: 'fixture-b' }), advanced({ quality_cohort_fingerprint: 'other' }),
        advanced({ quality_cohort_fingerprint: 'legacy', prompt_fingerprint: null }),
        advanced({ quality_cohort_fingerprint: 'edited', prompt_fingerprint: 'obsolete' }),
        advanced({ model: 'only-deterministic', quality_score: null })
    ]);
    const { series } = await service.getGeneralistLeaderboard({
        series: 'all', axis: 'deterministic', challengeScope: 'advanced'
    });
    const headline = (id, m = model, h = host) => series.find(s => s.qualityCohortFingerprint === id)
        .groups.find(g => g.model === m && g.host === h).headline;
    expect(headline(cohort)).toMatchObject({
        totalTests: 1, promptCoverage: { covered: 1 },
        catalogProgress: { covered: 3, missing: 162, canComplete: true }
    });
    expect(headline(cohort, model, 'http://other.example:11434').catalogProgress.covered).toBe(1);
    expect(headline(cohort, 'fixture-b').catalogProgress.covered).toBe(2);
    expect(headline(cohort, 'only-deterministic').catalogProgress).toMatchObject({ covered: 0, canComplete: false });
    expect(headline('other').catalogProgress).toMatchObject({ covered: 1, canComplete: false });
    expect(headline('legacy').catalogProgress).toBeUndefined();
    expect(headline('edited').catalogProgress).toBeUndefined();
    expect(resumableCohorts).toHaveBeenCalledTimes(1);
    expect(resumableCohorts).toHaveBeenCalledWith(expect.arrayContaining([cohort, 'other']));
});

test('coverage counts distinct current valid quality results, including zero and review flags', async () => {
    await BenchmarkResult.collection.insertMany([
        answer(0, { quality_score: 0 }), answer(1, { needs_review: true, quality_score: 10 }),
        answer(2, { success: false }), answer(3, { infra_error: true }), answer(4, { excluded_from_leaderboard: true }),
        answer(5, { prompt_fingerprint: 'old' }), answer(6, { prompt_name: qualification[0].name }),
        answer(7, { quality_cohort_fingerprint: 'other' }), answer(165),
        ...[null, -1, 11, NaN, [8], '8'].map((value, i) => answer(i + 10, { quality_score: value }))
    ]);
    const scores = await loadCoverageSets([cohort], await loadCatalogPrompts());
    expect([...scores.keys()]).toEqual([cohort]);
    const valid = new Set([buildPromptFingerprint(prompts[0]), buildPromptFingerprint(prompts[1])]);
    expect(scores.get(cohort).get(model + '@@' + host)).toEqual({ covered: valid, graded: valid });
});

test('progress is ordered by editorial level, with missing and unclassified prompts retained', () => {
    const catalog = new Map([
        ['hard', { level: 5, rankingLevel: 10, inCore: true }],
        ['custom', { level: 3, rankingLevel: null }],
        ['known', { level: 3, rankingLevel: 4, inCore: true }],
        ['missing', { level: 2, rankingLevel: 4, inCore: true }],
        ['new', { level: 1, rankingLevel: 1 }]
    ]);
    const progress = catalogProgress(catalog, {
        covered: new Set(['hard', 'known', 'custom']), graded: new Set(['known', 'custom'])
    });
    expect(progress).toEqual({
        version: expect.any(String), total: 5, covered: 3, graded: 2, budgetOnly: 1, missing: 2,
        core: { covered: 2, total: 3 },
        byLevel: [
            { level: 1, total: 1, covered: 0, graded: 0, budgetOnly: 0 },
            { level: 4, total: 2, covered: 1, graded: 1, budgetOnly: 0 },
            { level: 10, total: 1, covered: 1, graded: 0, budgetOnly: 1 },
            { level: null, total: 1, covered: 1, graded: 1, budgetOnly: 0 }
        ]
    });
});

test('an edit reopens only that exercise, preserving the untouched scores and the comparison history', async () => {
    await BenchmarkResult.collection.insertMany([answer(0), answer(1)]);
    const first = prompts[0];
    try {
        await BenchmarkPrompt.updateOne({ _id: first._id }, { $set: { prompt: 'Revised exercise' } });
        const board = await service.getGeneralistLeaderboard({ series: 'all', axis: 'quality' });
        const group = board.series[0].groups[0];
        expect(group.headline.catalogProgress).toMatchObject({ covered: 1, total: 165, missing: 164, canComplete: true });
        expect(group.history).toHaveLength(1);
        expect(group.history[0].promptContentStale).toBe(true);
        expect(group.history[0].catalogProgress).toBeUndefined();
    } finally {
        await BenchmarkPrompt.updateOne({ _id: first._id }, { $set: { prompt: first.prompt } });
    }
});

test('JSON diagnostics stay with the displayed answers, host, model and series, including repetitions', async () => {
    const [hard, easy] = (await BenchmarkPrompt.insertMany([4, 2].map(level => ({
        name: 'structured-' + level, prompt: 'Return JSON ' + level, category: 'instruction', level,
        expected_answer: '{"answer":8}'
    })))).map(p => p.toObject());
    const json = (p, fields) => answer(0, {
        prompt_fingerprint: buildPromptFingerprint(p), prompt: p.prompt, prompt_name: p.name,
        prompt_level: p.level, prompt_category: p.category, expected_answer: p.expected_answer,
        response: p.expected_answer, ...fields
    });
    try {
        await BenchmarkResult.collection.insertMany([
            json(hard), json(hard, { response: '```json\n{"answer":8}\n```', quality_score: 4.5 }),
            json(hard, { response: '{"answer":7}', quality_score: 0 }),
            json(hard, { excluded_from_leaderboard: true }), json(hard, { infra_error: true }),
            json(hard, { prompt_fingerprint: 'retired' }), json(hard, { quality_score: null }),
            json(hard, { quality_cohort_fingerprint: 'other' }), json(hard, { model: 'another' }),
            json(hard, { host: 'other-host' }), json(easy), answer(4)
        ]);
        const options = { series: 'all', axis: 'quality' };
        const { series } = await service.getGeneralistLeaderboard({ ...options, challengeScope: 'advanced' });
        const group = series.find(s => s.qualityCohortFingerprint === cohort)
            .groups.find(g => g.model === model && g.host === host);
        expect(group.headline.jsonDiagnostics).toEqual({
            total: 3, contentCorrect: 2, formatCompliant: 2, contentOnly: 1, both: 1
        });
        expect(group.history.every(r => !r.jsonDiagnostics)).toBe(true);
        const all = await service.getGeneralistLeaderboard(options);
        expect(all.series.find(s => s.qualityCohortFingerprint === cohort)
            .groups.find(g => g.model === model && g.host === host).headline.jsonDiagnostics)
            .toEqual({ total: 4, contentCorrect: 3, formatCompliant: 3, contentOnly: 1, both: 2 });
        expect(await BenchmarkResult.countDocuments({ quality_score: 4.5 })).toBe(1);
    } finally {
        await BenchmarkPrompt.deleteMany({ _id: { $in: [hard._id, easy._id] } });
    }
});

test('series show uncertainty on paired questions without mixing modes, partial sets or repeats', async () => {
    const direct = { think: false, think_mode: 'final_only' };
    const rows = Array.from({ length: 45 }, (_, i) => [
        answer(i, { execution_settings: direct, latency: 2000 }),
        answer(i, { model: 'same', execution_settings: direct, latency: 1000, quality_score: i % 2 ? 9 : 7 }),
        answer(i, { model: 'lower', execution_settings: direct, quality_score: 4 }),
        answer(i, { model: 'thinking', execution_settings: { think: true, think_mode: 'explicit_thinking' } }),
        answer(i + 1, { model: 'shifted', execution_settings: direct, quality_score: 3 })
    ]).flat();
    await BenchmarkResult.collection.insertMany([...rows,
        answer(0, { model: 'same', execution_settings: direct, quality_score: 7 }),
        answer(90, { execution_settings: direct, excluded_from_leaderboard: true })
    ]);
    const { series } = await service.getGeneralistLeaderboard({ series: 'all', axis: 'quality' });
    const directSeries = series.find(s => s.reasoningMode === 'off');
    const find = name => directSeries.groups.find(g => g.model === name).headline;
    expect(find('same').pairedComparison).toMatchObject({
        prompts: 45, wins: 22, losses: 23, ties: 0, unresolved: true, sameSeries: true,
        reference: { model, host, cohort },
        details: {
            candidate: { attempts: 46, repeated: 1, varied: 0, meanMs: null },
            reference: { attempts: 45, repeated: 0, meanMs: 2000 },
            unequalCounts: 1, fixedPrompts: 0
        }
    });
    const { questions } = find('same').pairedComparison.details;
    expect(questions).toHaveLength(5);
    expect(Object.keys(questions[0]).sort()).toEqual(
        ['candidate', 'category', 'impact', 'level', 'name', 'reference', 'without']
    );
    expect(find('same').pairedComparison.low).toBeLessThan(0);
    expect(find('same').pairedComparison.high).toBeGreaterThan(0);
    expect(find(model).unresolvedPeers).toBe(1);
    expect(find('lower').pairedComparison).toMatchObject({ prompts: 45, low: -4, high: -4, unresolved: false });
    expect(find('shifted').pairedComparison).toBeUndefined();
    expect(series.find(s => s.reasoningMode === 'on').groups[0].headline.pairedComparison).toBeUndefined();
});

test('a failed attention check needs a regrade, not another generation', async () => {
    const failed = answer(164, { attention_check: { passed: false } });
    await BenchmarkResult.collection.insertMany([...Array.from({ length: 163 }, (_, i) => answer(i)), failed]);
    const read = async options => (await service.getGeneralistLeaderboard({ series: 'all', ...options }))
        .series[0].groups[0].headline.catalogProgress;
    expect(await read()).toMatchObject({ graded: 163, covered: 163, canComplete: true });
    await BenchmarkResult.collection.insertOne(answer(163));
    expect(await read()).toMatchObject({ graded: 164, covered: 164, canComplete: false });
    expect(await read({ evidence: 'generations' })).toMatchObject({ graded: 165, covered: 165, canComplete: false });
});
