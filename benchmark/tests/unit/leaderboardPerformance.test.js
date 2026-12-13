'use strict';
/**
 * Leaderboard performance and attempt summaries are computed on the server
 * over the rows behind each entry's score, with every attempt of the same
 * scope as the success-rate denominator. Real in-memory Mongo, because the
 * whole point is the aggregation.
 */
const mongoose = require('mongoose');
const mongoOptions = require('../../../shared/testing/mongoOptions');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const BenchmarkResult = require('../../models/BenchmarkResult');
const {
    attemptScope,
    entryKey,
    getLeaderboardPerformanceSummary,
    majorMinor,
    scorerVersionsByEntry
} = require('../../src/services/benchmark/leaderboardPerformance');

const {
    calculateAllGeneralistScores,
    getCategoryScoresByModel,
    getLeaderboardEntryStats
} = require('../../src/services/benchmark/generalistScoreAggregation');

let mongoServer;
const HOST = 'http://host-a.example:11434';
const COHORT = 'cohort-a';

function row(overrides = {}) {
    return {
        batch_id: new mongoose.Types.ObjectId(),
        model: 'model-x', host: HOST, prompt: 'p', response: 'r',
        success: true, quality_score: 8, scorer_version: '2.15.0',
        quality_cohort_fingerprint: COHORT,
        tokens: 100, latency: 5000, tokens_per_sec: 20, prompt_eval_duration_ms: 1000,
        timestamp: new Date('2026-09-22T00:00:00Z'),
        ...overrides
    };
}

beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), mongoOptions);
});
afterAll(async () => { await mongoose.disconnect(); await mongoServer.stop(); });
beforeEach(async () => { await BenchmarkResult.deleteMany({}); });

const scoreMatch = { success: true, infra_error: { $ne: true }, needs_review: { $ne: true },
    excluded_from_leaderboard: { $ne: true }, quality_score: { $ne: null }, host: HOST };

describe('attempt scope', () => {
    test('keeps the scope filters and drops outcome and score filters', () => {
        expect(attemptScope({ ...scoreMatch, prompt_level: { $gte: 4 }, quality_cohort_fingerprint: COHORT }))
            .toEqual({ host: HOST, prompt_level: { $gte: 4 }, quality_cohort_fingerprint: COHORT });
    });
});

describe('success rate', () => {
    test('uses every attempt of the scope as the denominator, minus infrastructure errors', async () => {
        await BenchmarkResult.insertMany([
            row(), row(), row({ quality_score: null }),                 // 3 successes, one unscored
            row({ success: false, quality_score: null, error: 'bad answer' }),
            row({ success: false, quality_score: null, infra_error: true, error: 'ECONNRESET' }),
            row({ needs_review: true })                                 // success, but out of the score
        ]);
        const summary = await getLeaderboardPerformanceSummary(scoreMatch);
        const { attempts, performance } = summary.lookup('model-x', HOST, COHORT);
        expect(attempts).toMatchObject({ attempts: 6, successes: 4, executionFailures: 1, infraErrors: 1,
            needsReview: 1, unscored: 1, successRate: 80, successRateDenominator: 5 });
        // Performance covers only the rows that carry the score.
        expect(performance.rows).toBe(2);
    });

    test('a set with failures never reads as 100%, and an empty denominator is unknown', async () => {
        await BenchmarkResult.insertMany([row(), row({ success: false, quality_score: null })]);
        expect((await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT).attempts.successRate).toBe(50);
        await BenchmarkResult.deleteMany({});
        await BenchmarkResult.insertMany([row({ success: false, quality_score: null, infra_error: true })]);
        const { attempts } = (await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT);
        expect(attempts).toMatchObject({ attempts: 1, successRate: null, successRateDenominator: 0 });
    });
});

describe('performance', () => {
    test('separates total and generation throughput and measured from baseline TTFT', async () => {
        await BenchmarkResult.insertMany([
            // The older row carries the baseline; the newer one has none.
            row({ tokens: 100, latency: 5000, tokens_per_sec: 20, prompt_eval_duration_ms: 1000,
                time_to_first_token_ms: 400, ttft_measurement: 'streamed_wall_clock',
                performance_baseline: { timeToFirstTokenMs: 150, ttftMeasurement: 'streamed_wall_clock' },
                timestamp: new Date('2026-09-21T00:00:00Z') }),
            row({ tokens: 100, latency: 10000, tokens_per_sec: 10, prompt_eval_duration_ms: null,
                time_to_first_token_ms: 900, ttft_measurement: null, timestamp: new Date('2026-09-22T00:00:00Z') })
        ]);
        const { performance } = (await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT);
        expect(performance.tokensPerSecTotal).toMatchObject({ mean: 15, median: 15, sampleSize: 2 });
        // 100 tokens over (5000 - 1000) ms; the second row has no prompt evaluation time.
        expect(performance.tokensPerSecGeneration).toMatchObject({ mean: 25, sampleSize: 1 });
        expect(performance.latencyMs).toMatchObject({ mean: 7500, p95: 10000, sampleSize: 2 });
        expect(performance.ttftMs).toEqual({ measured: { mean: 400, sampleSize: 1 }, hostBaseline: 150 });
    });

    test('keeps cohorts, hosts and models apart', async () => {
        await BenchmarkResult.insertMany([
            row({ tokens_per_sec: 10 }),
            row({ tokens_per_sec: 50, quality_cohort_fingerprint: 'cohort-b' }),
            row({ tokens_per_sec: 90, host: 'http://host-b.example:11434' })
        ]);
        const summary = await getLeaderboardPerformanceSummary({ ...scoreMatch, host: { $exists: true } });
        expect(summary.lookup('model-x', HOST, COHORT).performance.tokensPerSecTotal.mean).toBe(10);
        expect(summary.lookup('model-x', HOST, 'cohort-b').performance.tokensPerSecTotal.mean).toBe(50);
        expect(summary.lookup('model-x', 'http://host-b.example:11434', COHORT).performance.tokensPerSecTotal.mean).toBe(90);
        expect(summary.lookup('model-x', HOST, 'cohort-none')).toEqual({ performance: null, attempts: null });
    });

    test('reports the plain mean of the axis field per cohort, on that field\'s scale', async () => {
        await BenchmarkResult.insertMany([
            row({ quality_score: 8, composite_score: 80 }),
            row({ quality_score: 6, composite_score: 60 }),
            row({ quality_score: 9, composite_score: 90, quality_cohort_fingerprint: 'cohort-b' })
        ]);
        const quality = await getLeaderboardPerformanceSummary(scoreMatch, { scoreField: 'quality_score' });
        expect(quality.lookup('model-x', HOST, COHORT).performance.score).toEqual({ field: 'quality_score', scale: 10, mean: 7, sampleSize: 2 });
        expect(quality.lookup('model-x', HOST, 'cohort-b').performance.score).toEqual({ field: 'quality_score', scale: 10, mean: 9, sampleSize: 1 });
        const composite = await getLeaderboardPerformanceSummary(scoreMatch, { scoreField: 'composite_score' });
        expect(composite.lookup('model-x', HOST, COHORT).performance.score).toEqual({ field: 'composite_score', scale: 100, mean: 70, sampleSize: 2 });
        // Without an axis there is no mean to report.
        expect((await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT).performance.score).toBeNull();
    });

    test('reports the most used judge, contexts and scorer versions', async () => {
        await BenchmarkResult.insertMany([
            row({ judge_model: 'judge-a', execution_settings: { num_ctx: 8192 } }),
            row({ judge_model: 'judge-a', execution_settings: { num_ctx: 8192 } }),
            row({ judge_model: 'judge-b', execution_settings: { num_ctx: 65536 }, scorer_version: null })
        ]);
        const { performance } = (await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT);
        expect(performance.judgeModel).toBe('judge-a');
        expect(performance.contexts).toEqual({ 8192: 2, 65536: 1 });
        expect(performance.scorerVersions).toEqual({ '2.15.0': 2, unversioned: 1 });
        expect(performance.mixedScorerVersions).toBe(false);
    });
});

describe('rows written before a field existed', () => {
    test('are counted as unversioned and keep the per-row arrays aligned', async () => {
        // Raw inserts bypass Mongoose defaults, so these fields are missing, not null.
        await BenchmarkResult.collection.insertMany([
            { model: 'model-x', host: HOST, quality_cohort_fingerprint: COHORT, success: true, quality_score: 7,
              tokens: 100, latency: 5000, tokens_per_sec: 20, timestamp: new Date('2026-09-20T00:00:00Z') },
            { model: 'model-x', host: HOST, quality_cohort_fingerprint: COHORT, success: true, quality_score: 7,
              tokens: 100, latency: 5000, tokens_per_sec: 20, prompt_eval_duration_ms: 1000, scorer_version: '2.15.0',
              timestamp: new Date('2026-09-21T00:00:00Z') }
        ]);
        const { performance } = (await getLeaderboardPerformanceSummary(scoreMatch)).lookup('model-x', HOST, COHORT);
        expect(performance.rows).toBe(2);
        expect(performance.scorerVersions).toEqual({ '2.15.0': 1, unversioned: 1 });
        // Only the row with a recorded prompt evaluation time yields a generation rate: 100 / 4 s.
        expect(performance.tokensPerSecGeneration).toMatchObject({ mean: 25, sampleSize: 1 });
        expect(performance.tokensPerSecTotal).toMatchObject({ mean: 20, sampleSize: 2 });
        const versions = await scorerVersionsByEntry(scoreMatch);
        expect(versions.get(`model-x@@${HOST}`)).toEqual({ counts: { '2.15.0': 1, unversioned: 1 }, mixed: false });
    });
});

describe('scorer version guard', () => {
    test('flags an entry whose scored rows span two scorer generations', async () => {
        await BenchmarkResult.insertMany([
            row({ scorer_version: '2.14.0' }), row({ scorer_version: '2.15.0' }),
            row({ model: 'model-y', scorer_version: '2.15.0' }), row({ model: 'model-y', scorer_version: '2.15.1' })
        ]);
        const versions = await scorerVersionsByEntry({ ...scoreMatch });
        expect(versions.get(`model-x@@${HOST}`)).toEqual({ counts: { '2.14.0': 1, '2.15.0': 1 }, mixed: true });
        expect(versions.get(`model-y@@${HOST}`)).toEqual({ counts: { '2.15.0': 1, '2.15.1': 1 }, mixed: false });
        expect(majorMinor('2.15.1')).toBe('2.15');
        expect(majorMinor(null)).toBeNull();
    });
});

test('one model on one host keeps separate scores, uncertainty, exclusions and provenance for each series', async () => {
    const first = { prompt_category: 'coding', prompt_level: 3, execution_settings: { num_ctx: 4096 } };
    const second = { ...first, quality_cohort_fingerprint: 'cohort-b', scorer_version: '3.1.0',
        execution_settings: { num_ctx: 8192 }, scoring_method: 'empty_response' };
    await BenchmarkResult.collection.insertMany([
        row({ ...first, prompt_name: 'prompt-1', quality_score: 2 }),
        row({ ...first, prompt_name: 'prompt-2', quality_score: 8 }),
        row({ ...first, model: 'peer', prompt_name: 'prompt-1', quality_score: 8 }),
        row({ ...first, model: 'peer', prompt_name: 'prompt-2', quality_score: 8 }),
        row({ ...second, prompt_name: 'prompt-1', quality_score: 0 }),
        row({ ...second, prompt_name: 'prompt-2', quality_score: 0 }),
        row({ ...second, prompt_category: 'math', success: false, infra_error: true })
    ]);
    const match = { host: HOST, success: true };
    const options = { groupByCohort: true, scoreField: 'quality_score' };
    const [categoryMap, stats, versions] = await Promise.all([
        getCategoryScoresByModel(match, options), getLeaderboardEntryStats(match, options),
        scorerVersionsByEntry(match, options)
    ]);
    const keyA = entryKey('model-x', HOST, COHORT);
    const keyB = entryKey('model-x', HOST, 'cohort-b');
    expect(categoryMap.get(keyA).coding).toMatchObject({ avg: 5, count: 2, repeat_count: 2,
        uncertainty_count: 2, consistency_basis: 'prompt_residual', residual_count: 2 });
    expect(categoryMap.get(keyA)).not.toHaveProperty('math');
    expect(categoryMap.get(keyB)).toMatchObject({
        coding: { avg: 0, count: 2, repeat_count: 2, uncertainty_count: 2, consistency_basis: 'none' },
        math: { attempted: true, count: 0 }
    });

    const scores = await calculateAllGeneralistScores(match, { ...options, categoryMap, categoryWeights: { coding: 1 } });
    expect(scores.get(keyA)).toMatchObject({ filtered: false, emptyRate: 0, weightedSum: 50 });
    expect(scores.get(keyB)).toMatchObject({ filtered: true, emptyRate: 100 });
    expect(stats.get(keyA)).toMatchObject({ totalRows: 2, contextCounts: { 4096: 2 }, qualityCohortFingerprint: COHORT });
    expect(stats.get(keyB)).toMatchObject({ totalRows: 2, contextCounts: { 8192: 2 }, qualityCohortFingerprint: 'cohort-b' });
    expect(versions.get(keyA)).toEqual({ counts: { '2.15.0': 2 }, mixed: false });
    expect(versions.get(keyB)).toEqual({ counts: { '3.1.0': 2 }, mixed: false });
});

describe('generation, evaluation and rank eligibility', () => {
    const { applyScoresToResult, buildResultScoreContext } = require('../../src/services/benchmark/judgeExecutor');
    const { calculateGeneralistScoreFromCategories } = require('../../src/services/benchmark/generalistScoreCalculator');
    const grade = { scoring_method: 'llm_judge', quality_score: 9, subjective_score: 9 };
    const failure = { scoring_method: 'llm_failed', quality_score: null, error: 'HTTP 503: network' };

    test('counts each outcome once, retains the judge diagnosis and admits a later grade', async () => {
        const [good, pending, interrupted] = await BenchmarkResult.insertMany([
            row({ prompt_category: 'knowledge' }),
            row({ prompt_category: 'reasoning', quality_score: null, infra_error: false, scoring_method: 'pending' }),
            row({ prompt_category: 'coding', success: false, quality_score: null, infra_error: true, error_type: 'infra' })
        ]);
        const ctx = buildResultScoreContext(pending);
        await applyScoresToResult(pending._id, failure, ctx);
        const read = () => BenchmarkResult.findById(pending._id).lean();
        const failed = await read();
        expect(failed).toMatchObject({
            success: true, infra_error: false, quality_score: null, composite_score: null,
            judge_error: { type: 'infra', httpStatus: 503, infra: true }, error: failure.error
        });
        const summary = await getLeaderboardPerformanceSummary(scoreMatch);
        expect(summary.lookup(good.model, HOST, COHORT).attempts).toMatchObject({
            attempts: 3, generated: 2, evaluated: 1, judgeFailures: 1, unscored: 1,
            successes: 2, infraErrors: 1, successRate: 100, successRateDenominator: 2
        });
        const categories = (await getCategoryScoresByModel(scoreMatch)).get(good.model + '@@' + HOST);
        expect(categories).toMatchObject({
            knowledge: { count: 1, avg: 8 },
            reasoning: { count: 0, attempted: true, judge_failed: true },
            coding: { count: 0, attempted: true }
        });
        const score = calculateGeneralistScoreFromCategories(categories);
        expect(score.coveragePenalty).toBeLessThan(calculateGeneralistScoreFromCategories({ knowledge: categories.knowledge }).coveragePenalty);
        expect(await BenchmarkResult.countDocuments(scoreMatch)).toBe(1);
        await applyScoresToResult(pending._id, grade, buildResultScoreContext(failed));
        expect(await read()).toMatchObject({
            quality_score: 9, subjective_score: 9, success: true, infra_error: false,
            error: null, error_type: null, error_http_status: null, judge_error: null,
            judge_error_history: [{ type: 'infra', httpStatus: 503, message: failure.error }]
        });
        expect(await BenchmarkResult.countDocuments(scoreMatch)).toBe(2);
        await expect(applyScoresToResult(interrupted._id, grade, ctx)).rejects.toThrow('successful execution');
        expect(await BenchmarkResult.findById(interrupted._id).lean()).toMatchObject({ success: false, infra_error: true, quality_score: null });
    });

    test('clears a legacy judge classifier only for known judge failures and preserves explicit exclusions', async () => {
        const legacy = { scoring_method: 'llm_failed', quality_score: null, infra_error: true, error: failure.error,
            error_type: 'infra', error_http_status: 503, deterministic_score: 7, judge_confidence: 0.9 };
        const rows = await BenchmarkResult.insertMany([
            row(legacy), row({ ...legacy, excluded_from_leaderboard: true }),
            row({ ...legacy, scoring_method: 'pending', failure_classification: 'infra' })
        ]);
        for (const prior of rows) await applyScoresToResult(prior._id, grade, buildResultScoreContext(prior));
        const updated = await BenchmarkResult.findById(rows[0]._id).lean();
        expect(updated).toMatchObject({ infra_error: false, error_type: null, error_http_status: null,
            deterministic_score: null, judge_confidence: null, judge_error_history: [{ httpStatus: 503, legacy: true }] });
        expect((await BenchmarkResult.find(scoreMatch).distinct('_id')).map(String)).toEqual([String(rows[0]._id)]);
        expect((await BenchmarkResult.findById(rows[1]._id)).excluded_from_leaderboard).toBe(true);
        expect((await BenchmarkResult.findById(rows[2]._id)).infra_error).toBe(true);
    });

    test('keeps the numerator a subset of the denominator even on historical mixed flags', async () => {
        const cases = [];
        for (const success of [true, false]) for (const infra_error of [true, false]) {
            for (const quality_score of [null, 0]) {
                cases.push(row({ success, infra_error, quality_score, model: 'candidate-' + cases.length }));
            }
        }
        await BenchmarkResult.collection.insertMany(cases);
        const summary = await getLeaderboardPerformanceSummary(scoreMatch);
        for (const item of cases) {
            const { attempts } = summary.lookup(item.model, HOST, COHORT);
            expect(attempts.successes).toBeLessThanOrEqual(attempts.successRateDenominator);
            expect(attempts.generated).toBe(Number(item.success));
            expect(attempts.evaluated).toBe(Number(item.success && item.quality_score !== null));
            expect(attempts.successRate).toBe(item.infra_error ? null : item.success ? 100 : 0);
        }
    });

    test.each(['quality_score', 'composite_score', 'subjective_score', 'deterministic_score'])(
        'counts unavailable categories in scope, isolating hosts, levels, prompts and cohorts for %s', async scoreField => {
            const base = { prompt_fingerprint: 'current', prompt_level: 4, [scoreField]: null };
            const unavailable = { ...base, success: false, infra_error: true, needs_review: true,
                excluded_from_leaderboard: true, scoring_method: 'exec_failed' };
            await BenchmarkResult.collection.insertMany([
                row({ ...base, prompt_category: 'knowledge', [scoreField]: 7 }),
                row({ ...base, prompt_category: 'knowledge' }),
                row({ ...unavailable, prompt_category: 'coding' }),
                row({ ...base, prompt_category: 'math', scoring_method: 'pending' }),
                row({ ...unavailable, prompt_category: 'creative', quality_cohort_fingerprint: 'different' }),
                row({ ...unavailable, prompt_category: 'creative', host: 'http://other:11434' }),
                row({ ...unavailable, prompt_category: 'creative', prompt_level: 1 }),
                row({ ...unavailable, prompt_category: 'creative', prompt_fingerprint: 'obsolete' }),
                row({ ...base, prompt_category: 'creative', excluded_from_leaderboard: true }),
                row({ ...unavailable, prompt_category: 'coding', model: 'infra-only' }),
                row({ ...base, prompt_category: 'coding', model: 'unscored-only' })
            ]);
            const match = { success: true, host: HOST, infra_error: { $ne: true }, excluded_from_leaderboard: { $ne: true },
                [scoreField]: { $ne: null }, prompt_level: { $gte: 4 },
                $and: [{ $or: [{ prompt_fingerprint: 'current' }, { prompt_fingerprint: 'other-current' }] }] };
            const categories = await getCategoryScoresByModel(match, { scoreField, groupByCohort: true });
            expect(categories.size).toBe(1);
            const entry = categories.get(entryKey('model-x', HOST, COHORT));
            expect(entry).toMatchObject({ knowledge: { avg: 7, count: 1 }, coding: { count: 0, attempted: true }, math: { count: 0, attempted: true } });
            expect(entry).not.toHaveProperty('creative');
            expect(entry).not.toHaveProperty('reasoning');
        });
});
