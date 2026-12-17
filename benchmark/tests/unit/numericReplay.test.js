'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../shared/testing/mongoOptions');
const { buildPromptFingerprint } = require('../../../shared/benchmarkTargetContract');
const Batch = require('../../models/BenchmarkBatch');
const Prompt = require('../../models/BenchmarkPrompt');
const Result = require('../../models/BenchmarkResult');
const { cohortFingerprintForBatch } = require('../../src/services/benchmark/qualityCohort');
const { calculateCompositeScore } = require('../../src/services/scoring/compositeScorer');
const { replayNumericGrades } = require('../../src/services/measurementCoverage/numericReplay');

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

let server, batch, prompt, cohort;
beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri(), mongoOptions);
    prompt = (await Prompt.create({
        name: 'Net amount', prompt: 'Compute 80 minus 28.', level: 2, category: 'math',
        evaluation_authority: 'deterministic', expected_answer: '52',
        deterministic_scoring: { type: 'numeric', strict: true, numeric_tolerance: 0.0001 },
        output_contract: { type: 'number_only' }
    })).toObject();
    batch = (await Batch.create({
        run_name: 'completed run', host: 'http://one:11434', models: ['candidate'], levels: [2], total_tests: 3,
        status: 'completed', judge_status: 'completed', authority_state: 'authoritative',
        judge_config: { host: 'http://two:11434', model: 'test-judge' }, execution_config: { temperature: 0 }
    })).toObject();
    cohort = await cohortFingerprintForBatch(batch, batch.judge_config, { scorerVersion: '2.23.0' });
    await Batch.updateOne({ _id: batch._id }, { $set: { quality_cohort_fingerprint: cohort } });
});
beforeEach(async () => { await Result.deleteMany({}); });
afterAll(async () => { await mongoose.disconnect(); await server.stop(); });

async function answer(score, response, extra = {}) {
    const metrics = { latency: 7000, tokens_per_sec: 12, performance_baseline: { latencyMs: 300, tokensPerSec: 97 } };
    const c = calculateCompositeScore({ ...metrics, quality_score: score }, 'math');
    const row = {
        ...metrics, batch_id: batch._id, host: batch.host, model: 'candidate', success: true, response,
        prompt: prompt.prompt, prompt_name: prompt.name, prompt_category: 'math', prompt_level: 2,
        prompt_id: String(prompt._id), prompt_fingerprint: buildPromptFingerprint(prompt),
        expected_answer: prompt.expected_answer, output_contract: prompt.output_contract,
        deterministic_scoring: prompt.deterministic_scoring, prompt_snapshot_embedded: true,
        scoring_type: 'math', evaluation_authority: 'deterministic', scoring_method: 'deterministic',
        deterministic_type: 'numeric', scorer_version: '2.23.0', quality_cohort_fingerprint: cohort,
        quality_score: score, deterministic_score: score, semantic_score: score, quality_breakdown: { overall: score },
        quality_explanation: 'Original calculation', matched_expected: score === 10, deterministic_pass: score === 10,
        composite_score: c.composite_score, normalized_scores: c.normalized, composite_profile_used: c.composite_profile_used,
        composite_formula: 'deterministic_only', format_score: 4, format_compliant: false,
        updated_at: new Date(), timestamp: new Date(), ...extra
    };
    return (await Result.collection.insertOne(row)).insertedId;
}

test('previews both directions and atomically preserves each prior grade without splitting a mixed cohort', async () => {
    const up = await answer(1, 'The total is 80 - 28.\n\n52', { scorer_history: [{ scorer_version: '2.22.0', quality_score: 1 }] });
    const down = await answer(10, 'x = 52\n\n30');
    const same = await answer(10, 'x = 52\n52');
    const other = await answer(7, 'Explanation', { scoring_method: 'decomposed' });
    const before = await Result.find().sort({ _id: 1 }).lean();
    const preview = await replayNumericGrades();
    expect(preview).toMatchObject({ examined: 3, written: 0, unchanged: 1, skipped: {}, changes: [
        { id: String(up), before: 1, after: 10 }, { id: String(down), before: 10, after: 1 }
    ] });
    expect(await Result.find().sort({ _id: 1 }).lean()).toEqual(before);
    await expect(replayNumericGrades({ apply: preview.digest })).resolves.toMatchObject({ written: 2 });
    const updated = await Result.findById(up).lean();
    const c = calculateCompositeScore({ ...before[0], quality_score: 10 }, 'math');
    expect(updated).toMatchObject({
        quality_score: 10, quality_breakdown: { overall: 10 }, deterministic_score: 10, deterministic_pass: true,
        semantic_score: 10, matched_expected: true, format_score: 4, format_compliant: false,
        composite_score: c.composite_score, normalized_scores: c.normalized, numeric_scorer_version: '2.24.0',
        scorer_version: '2.23.0', quality_cohort_fingerprint: cohort, response: before[0].response,
        timestamp: before[0].timestamp, prompt_fingerprint: before[0].prompt_fingerprint
    });
    expect(updated.scorer_history).toHaveLength(2);
    expect(updated.scorer_history[0]).toEqual(before[0].scorer_history[0]);
    expect(updated.scorer_history[1]).toMatchObject({
        scorer_version: '2.23.0', target_scorer_version: '2.24.0', target_quality_score: 10,
        quality_score: 1, composite_score: before[0].composite_score, quality_cohort_fingerprint: cohort,
        replay_digest: preview.digest, rules: ['numeric_replay'], carried_at: expect.any(Date),
        previous: { quality_score: 1, deterministic_pass: false, normalized_scores: before[0].normalized_scores,
            quality_explanation: 'Original calculation' }
    });
    expect((await Result.findById(down).lean()).quality_score).toBe(1);
    expect(await Result.findById(same).lean()).toEqual(before[2]);
    expect(await Result.findById(other).lean()).toEqual(before[3]);
    expect(await Result.countDocuments({ quality_cohort_fingerprint: cohort })).toBe(4);
    await expect(replayNumericGrades({ apply: preview.digest })).rejects.toThrow(/digest changed/);
    const again = await replayNumericGrades();
    expect(again.changes).toHaveLength(0);
    expect((await replayNumericGrades({ apply: again.digest })).written).toBe(0);
    expect(await Result.findById(up).lean()).toEqual(updated);
});

test('refuses to replace ineligible, stale, reviewed, incomplete or nonterminal grades', async () => {
    const overrides = [
        { human_score: 0 }, { human_review_status: 'approved' }, { human_reviewed_at: new Date() },
        { excluded_from_leaderboard: true }, { needs_review: true }, { prompt_snapshot_embedded: false },
        { expected_answer: '35' }, { prompt: 'Different' }, { output_contract: { type: 'regex', pattern: '.*' } },
        { deterministic_scoring: { ...prompt.deterministic_scoring, numeric_tolerance: 1 } },
        { deterministic_scoring: { ...prompt.deterministic_scoring, validator: 'custom' } },
        { success: false }, { truncation: { response_truncated: true } }, { infra_error: true },
        { quality_cohort_fingerprint: 'other' }, { batch_id: new mongoose.Types.ObjectId() },
        { normalized_scores: {} }, { format_score: 10 }, { judge_scores: [{}] }, { deterministic_score: 4 }
    ];
    for (const extra of overrides) await answer(1, 'Total = 80 - 28\n52', extra);
    await answer(1, '52', { scorer_version: '2.21.0' });
    await answer(1, '52', { deterministic_scoring: { type: 'numeric' } });
    const preview = await replayNumericGrades();
    expect(preview.examined).toBe(overrides.length);
    expect(Object.values(preview.skipped).reduce((n, count) => n + count, 0)).toBe(overrides.length);
    expect(preview.changes).toEqual([]);
});

test('a preview binds even a change of working that gives the same corrected number', async () => {
    const id = await answer(1, 'Total = 80 - 28\n52');
    const preview = await replayNumericGrades();
    await Result.collection.updateOne({ _id: id }, { $set: { response: 'Total = 90 - 38\n52' } });
    await expect(replayNumericGrades({ apply: preview.digest })).rejects.toThrow(/digest changed/);
    expect(await Result.findById(id).lean()).not.toHaveProperty('scorer_history');
});

test('a human decision after planning wins even without a timestamp change', async () => {
    const id = await answer(1, 'Total = 80 - 28\n52');
    const preview = await replayNumericGrades();
    const update = Result.collection.updateOne.bind(Result.collection);
    const spy = jest.spyOn(Result.collection, 'updateOne').mockImplementationOnce(async (...args) => {
        await update({ _id: id }, { $set: { human_review_status: 'approved' } });
        return update(...args);
    });
    try {
        await expect(replayNumericGrades({ apply: preview.digest })).rejects.toThrow(/changed/);
    } finally { spy.mockRestore(); }
    expect(await Result.findById(id).lean()).toMatchObject({ quality_score: 1, human_review_status: 'approved' });
});

test('an interrupted apply can resume without revising the same answer twice', async () => {
    const first = await answer(1, 'Total = 80 - 28\n52');
    const second = await answer(1, 'Total = 80 - 28\n52');
    const preview = await replayNumericGrades();
    const update = Result.collection.updateOne.bind(Result.collection);
    const spy = jest.spyOn(Result.collection, 'updateOne').mockImplementationOnce(update)
        .mockRejectedValueOnce(new Error('interruption'));
    try {
        await expect(replayNumericGrades({ apply: preview.digest })).rejects.toThrow('interruption');
    } finally { spy.mockRestore(); }
    const remaining = await replayNumericGrades();
    expect(remaining.changes.map(x => x.id)).toEqual([String(second)]);
    expect((await replayNumericGrades({ apply: remaining.digest })).written).toBe(1);
    for (const id of [first, second]) expect((await Result.findById(id).lean()).scorer_history).toHaveLength(1);
});
