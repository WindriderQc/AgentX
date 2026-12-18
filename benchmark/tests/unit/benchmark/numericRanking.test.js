'use strict';

jest.mock('../../../src/services/benchmark/blindQualification', () => ({
    currentBlindQualification: jest.fn(async () => 'verified')
}));
const { currentBlindQualification } = require('../../../src/services/benchmark/blindQualification');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../../shared/testing/mongoOptions');
const Result = require('../../../models/BenchmarkResult');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { readRanking, aggregate, pendingNumeric } = require('../../../src/services/benchmark/currentGrades');
const { detailAssessments } = require('../../../src/services/benchmark/numericRanking');
const { formatBatchResults } = require('../../../src/services/benchmark/batchResultDetails');

let server;
beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri(), mongoOptions);
}, 30000);
beforeEach(async () => { await Result.deleteMany({}); });
afterAll(async () => { await mongoose.disconnect(); await server.stop(); });

const sample = {
    success: true, scorer_version: SCORER_VERSION, prompt_category: 'math',
    deterministic_scoring: { type: 'numeric' }, response: '8', expected_answer: '9',
    scoring_method: 'decomposed', attention_check: { passed: true },
    quality_breakdown: { method: 5, rigor: 5, clarity: 5 }, quality_score: 4,
    quality_cohort_fingerprint: 'cohort', model: 'candidate', host: 'local', prompt: 'How many?',
    execution_settings: { think: true }, latency: 700, tokens_per_sec: 12
};

test('the same recorded generation is read consistently by the ranking and inspector', async () => {
    const rows = [
        { prompt_fingerprint: 'a' }, { prompt_fingerprint: 'b', prompt: 'Show your work.',
            decomposed_breakdown: { blind_protocol: 'blind-math/v2', blind_qualification: 'verified', blind_math_record: 'math' } },
        { prompt_fingerprint: 'c', human_score: 4, attention_check: { passed: false } },
        { prompt_fingerprint: 'd', prompt: 'Show all steps.', response: '9', scoring_method: 'deterministic',
            quality_score: 10, quality_breakdown: null, attention_check: null },
        { prompt_fingerprint: 'e', response: '8 or 9' },
        { prompt_fingerprint: 'f', deterministic_scoring: { type: 'json' } },
        { prompt_fingerprint: 'g', response: '9' }
    ].map(r => ({ ...sample, ...r }));
    await Result.collection.insertMany(rows);
    const read = () => aggregate([{ $sort: { prompt_fingerprint: 1 } }]);
    const [ranked, raw] = await Promise.all([
        readRanking({}, async () => {
            expect(pendingNumeric({ model: 'candidate', host: 'local', qualityCohortFingerprint: 'cohort' }).sort())
                .toEqual(['d', 'e']);
            return read();
        }),
        readRanking({ evidence: 'generations' }, read)
    ]);
    expect(ranked.map(r => [r.prompt_fingerprint, r.quality_score])).toEqual([
        ['a', 0], ['b', 1], ['c', 4], ['f', 4], ['g', 10]
    ]);
    expect(ranked[1]).toMatchObject({ deterministic_score: 0, subjective_score: 5, latency: 700 });
    expect(raw.map(r => r.quality_score)).toEqual([4, 4, 4, 10, 4, 4, 4]);
    expect(raw.every(r => r.numericAnswer === undefined)).toBe(true);
    const assessments = await detailAssessments(raw);
    expect(assessments.get(String(raw[1]._id))).toMatchObject({ rankingScore: 1, recordedScore: 4 });
    const [batch] = await formatBatchResults([raw[1]], { includeTextPayload: true });
    expect(batch.numericAssessment.rankingScore).toBe(1);
    expect(batch.execution_settings).toBeUndefined();
    currentBlindQualification.mockResolvedValueOnce(null);
    const suspended = await detailAssessments(raw);
    expect(suspended.get(String(raw[1]._id)).rankingScore).toBeNull();
    expect((await Result.findById(raw[1]._id).lean()).quality_score).toBe(4);
});

test('a new grade waits for the next snapshot and a concurrent human correction wins immediately', async () => {
    const { insertedId } = await Result.collection.insertOne({ ...sample });
    const read = () => aggregate([{ $project: { quality_score: 1 } }]);
    await readRanking({}, async () => {
        await Result.collection.insertOne({ ...sample });
        await Result.collection.updateOne({ _id: insertedId }, { $set: { human_score: 7, quality_score: 7 } });
        expect(await read()).toEqual([{ _id: insertedId, quality_score: 7 }]);
    });
    const latest = await readRanking({}, read);
    expect(latest.map(r => r.quality_score).sort()).toEqual([0, 7]);
});
