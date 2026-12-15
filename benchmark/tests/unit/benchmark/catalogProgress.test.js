'use strict';

const mongoose = require('mongoose');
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
const { loadCoverageSets } = require('../../../src/services/benchmark/catalogProgress');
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
        quality_cohort_fingerprint: cohort, scorer_version: '2.23.0', ...overrides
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
    const partial = { covered: 64, missing: 101, total: 165, canComplete: true };
    expect(first.groups[0].headline).toMatchObject({
        totalTests: 65, catalogProgress: partial,
        promptCoverage: { boardPrompts: 64, covered: 64, missingCount: 0 }
    });
    expect(first.leaderboard[0].catalogProgress).toEqual(partial);
    expect(resumableCohorts).toHaveBeenCalledWith([cohort]);

    await BenchmarkResult.collection.insertMany(Array.from({ length: 101 }, (_, i) => answer(i + 64)));
    const { series } = await service.getGeneralistLeaderboard({ series: 'all' });
    expect(series[0].groups[0].headline.catalogProgress).toEqual({
        covered: 165, missing: 0, total: 165, canComplete: false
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
    expect(scores.get(cohort).get(model + '@@' + host)).toEqual(new Set([
        buildPromptFingerprint(prompts[0]), buildPromptFingerprint(prompts[1])
    ]));
});

test('an edit reopens only that exercise, preserving the untouched scores and the comparison history', async () => {
    await BenchmarkResult.collection.insertMany([answer(0), answer(1)]);
    const first = prompts[0];
    try {
        await BenchmarkPrompt.updateOne({ _id: first._id }, { $set: { prompt: 'Revised exercise' } });
        const board = await service.getGeneralistLeaderboard({ series: 'all', axis: 'quality' });
        const group = board.series[0].groups[0];
        expect(group.headline.catalogProgress).toEqual({ covered: 1, total: 165, missing: 164, canComplete: true });
        expect(group.history).toHaveLength(1);
        expect(group.history[0].promptContentStale).toBe(true);
        expect(group.history[0].catalogProgress).toBeUndefined();
    } finally {
        await BenchmarkPrompt.updateOne({ _id: first._id }, { $set: { prompt: first.prompt } });
    }
});
