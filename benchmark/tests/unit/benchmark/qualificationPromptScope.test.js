'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../../shared/testing/mongoOptions');
const { generalPromptFilter, QUALIFICATION_PROMPT_NAMES, isQualificationPrompt } = require('../../../../shared/benchmarkQualification');
const focused = require('../../../data/benchmark-prompts-focused.json');
const challenges = require('../../../data/benchmark-prompts-challenge.json');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const { checkResponseBudgets } = require('../../../src/services/benchmark/preflightBudgets');
const { checkPromptCoverage } = require('../../../src/services/benchmark/preflight');
const { samplePromptsByDepth } = require('../../../src/services/benchmark/promptSampling');
const { loadCatalogPrompts } = require('../../../src/services/benchmark/promptComparison');
const { promptVersions } = require('../../../src/services/measurementCoverage/coverageQualification');
const { leaderboardScope } = require('../../../src/services/benchmark/leaderboardSeries');
const { attemptScope } = require('../../../src/services/benchmark/leaderboardPerformance');
const { calculateAllGeneralistScores } = require('../../../src/services/benchmark/generalistScoreAggregation');
const { getSummary } = require('../../../src/services/benchmark/results');

const regular = { name: 'General arithmetic', prompt: 'What is five plus three?', level: 3, category: 'math' };
let server, library, ordinary, scenario;

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri(), mongoOptions);
    library = await BenchmarkPrompt.insertMany([...focused, ...challenges, regular]);
    ordinary = library.at(-1);
    scenario = library[0];
});
afterAll(async () => { await mongoose.disconnect(); await server.stop(); });

test('all ten qualification identities are reserved in catalog and result snapshots', () => {
    expect(QUALIFICATION_PROMPT_NAMES).toHaveLength(10);
    expect([...QUALIFICATION_PROMPT_NAMES].sort()).toEqual(focused.map(p => p.name).sort());
    for (const prompt of focused) {
        expect(isQualificationPrompt(prompt)).toBe(true);
        expect(isQualificationPrompt({ prompt_name: prompt.name })).toBe(true);
    }
    expect(isQualificationPrompt(ordinary)).toBe(false);
    expect(isQualificationPrompt('A custom case')).toBe(false);
});

test('level, category, sampling and preflight use the general catalog while explicit qualifications remain accessible', async () => {
    const queries = [BenchmarkPrompt.getByLevel(3), BenchmarkPrompt.getByLevels([3, 4, 5]), BenchmarkPrompt.getByCategory('math')];
    for (const docs of await Promise.all(queries)) expect(docs.map(p => p.name)).toEqual([regular.name]);
    for (const depth of ['single', 'light', 'full']) {
        expect(samplePromptsByDepth(library, { 3: depth, 4: depth, 5: depth }).map(p => p.name)).toEqual([regular.name]);
    }
    expect((await checkPromptCoverage([3, 4, 5])).totalPrompts).toBe(1);
    expect((await checkPromptCoverage([], focused.map((_, i) => String(library[i]._id)))).totalPrompts).toBe(10);
    const challengeIds = library.slice(focused.length, -1).map(p => String(p._id));
    expect((await checkPromptCoverage([5], challengeIds)).totalPrompts).toBe(12);
    const budgets = promptIds => checkResponseBudgets([], {}, { host: 'test-host', model: 'test-judge', num_ctx: 8192 }, {
        levels: [3, 4, 5], promptIds, assessJudgeCategories: async () => ({}),
        resolveJudgeNumCtx: async () => ({ numCtx: 8192 })
    });
    expect(Object.keys((await budgets([])).judge.categories)).toEqual([regular.category]);
    expect(Object.keys((await budgets([String(scenario._id)])).judge.categories)).toEqual([scenario.category]);
});

test('automatic coverage cannot request a qualification ID including one saved in an older plan', async () => {
    const catalog = await loadCatalogPrompts();
    expect([...catalog.values()].map(p => p.name)).toEqual([regular.name]);
    await expect(promptVersions([String(ordinary._id)])).resolves.toHaveLength(1);
    await expect(promptVersions([String(library.at(-2)._id)])).rejects.toMatchObject({ code: 'COVERAGE_INTENT_CHANGED' });
    await expect(promptVersions([String(scenario._id)])).rejects.toMatchObject({ code: 'COVERAGE_INTENT_CHANGED' });
});

test('both boards and their denominators exclude named qualification results across campaigns, outcomes and scorer eras', async () => {
    const batchId = new mongoose.Types.ObjectId();
    const scored = (model, prompt, quality) => ({ batch_id: batchId, model, host: 'test-host', prompt: prompt.prompt,
        prompt_id: String(prompt._id), prompt_name: prompt.name, prompt_category: prompt.category, prompt_level: prompt.level,
        response: 'answer', success: true, scorer_version: '2.0.0', quality_score: quality, composite_score: quality,
        quality_cohort_fingerprint: 'legacy' });
    const base = scored('also-general', ordinary, 3);
    const dedicated = scored('qualification-only', scenario, 10);
    const challenge = scored('challenge-only', library.at(-2), 10);
    await BenchmarkResult.collection.insertMany([
        challenge, { ...challenge, model: base.model, prompt_fingerprint: 'challenge-fingerprint' },
        base, { ...dedicated, model: base.model, prompt_fingerprint: 'qualification-fingerprint' },
        { ...dedicated, success: false, quality_score: null },
        { ...dedicated, quality_cohort_fingerprint: 'dedicated' },
        { ...dedicated, model: 'second-qualification-only', quality_cohort_fingerprint: 'dedicated' }
    ]);
    for (const allSeries of [false, true]) {
        const scope = await leaderboardScope({ success: true, quality_score: { $ne: null } }, allSeries, 'quality_score');
        expect(await BenchmarkResult.countDocuments(scope.scoreMatch)).toBe(1);
        expect(await BenchmarkResult.countDocuments(attemptScope(scope.summaryMatch))).toBe(1);
        expect(scope.nonComparableRows.flatMap(row => row.promptNames)).not.toContain(scenario.name);
        if (!allSeries) expect(scope.selectedQualityCohortFingerprint).toBe('legacy');
    }
    const scores = await calculateAllGeneralistScores({ prompt_id: String(scenario._id) });
    expect(scores.size).toBe(0);
    expect((await getSummary()).leaderboard.map(row => row.model)).toEqual([base.model]);
    expect(await BenchmarkResult.countDocuments(generalPromptFilter('prompt_name', { prompt_name: 'unrelated' }))).toBe(0);
    // The explicit batch report retains every original answer and failure.
    expect(await BenchmarkResult.countDocuments({ batch_id: batchId })).toBe(7);
});
