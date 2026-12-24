'use strict';

jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));

const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { validateRequest, verifyDispatch, intentHash, seriesPattern, executionJudge } =
    require('../../../src/services/benchmark/calibrationSeriesRequest');
const { CANDIDATE_SCORER_VERSION } = require('../../../src/services/scoring/candidateRubric');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');

const judge = {
    host: 'http://judge.test:11000', model: 'example:tag', num_ctx: 2048, num_predict: 400,
    timeout: 10000, temperature: 0.1, seed: 2, max_retries: 0, think: false, voting_count: 1
};
const request = {
    seriesId: 'series-' + 'a'.repeat(32), requestId: 'slice-' + 'b'.repeat(32),
    queueRequestId: 'bfcc6aba-4841-4c6e-8e33-e4eae633bced', dispatchId: 'c84b2a2a-533e-4077-85d7-fb502798eb8a',
    offset: 0, count: 4, judge
};
const invalid = expect.objectContaining({ statusCode: 400, code: 'CALIBRATION_INVALID_REQUEST' });

test('accepts explicit settings at the slice boundaries', () => {
    expect(request.seriesId).toMatch(seriesPattern);
    expect(validateRequest(request)).toBeUndefined();
    expect(validateRequest({ ...request, offset: 999, count: 1,
        judge: { ...judge, host: 'https://judge.test', think: true, num_ctx: 512, temperature: 0 } })).toBeUndefined();
});

test('requires every field, including zero and false settings', () => {
    for (const key of Object.keys(request)) {
        const incomplete = { ...request };
        delete incomplete[key];
        expect(() => validateRequest(incomplete)).toThrow(invalid);
    }
    for (const key of Object.keys(judge)) {
        const incomplete = { ...judge };
        delete incomplete[key];
        expect(() => validateRequest({ ...request, judge: incomplete })).toThrow(invalid);
        expect(() => validateRequest({ ...request, judge: { ...judge, [key]: undefined } })).toThrow(invalid);
    }
});

test.each([
    { seriesId: 'unbound' }, { requestId: [request.requestId] }, { dispatchId: 'x' }, { queueRequestId: null },
    { offset: -1 }, { offset: 1000 }, { offset: 1.5 }, { count: 0 }, { count: 5 }, { count: '1' },
    { case_ids: [] }, { results: [] }, { judge: null }, { judge: [judge] }
])('rejects an invalid slice %j', changes => {
    expect(() => validateRequest({ ...request, ...changes })).toThrow(invalid);
});

test.each([
    { host: 'malformed' }, { host: 'ftp://judge.test' }, { host: 'http://user@judge.test' },
    { host: 'http://judge.test/path' }, { host: 'http://judge.test?x' }, { host: 'http://judge.test#x' },
    { host: 'http://0.0.0.0' }, { host: ' http://judge.test' },
    { model: '' }, { model: ' alias' }, { model: 'tag\n' }, { model: ['tag'] },
    { num_ctx: 511 }, { num_ctx: '512' }, { num_predict: 99 }, { timeout: 4999 }, { timeout: 2147483648 },
    { temperature: Infinity }, { temperature: -1 }, { temperature: '0' }, { seed: null }, { seed: 1.5 },
    { max_retries: -1 }, { max_retries: true }, { think: null }, { think: 'false' }, { voting_count: 2 },
    { multi_judge: {} }, { case_ids: [] }, { execution_contract: {} },
    { scorerVersion: null }, { scorerVersion: undefined }, { scorerVersion: SCORER_VERSION },
    { scorerVersion: 'latest' }, { scorerVersion: [CANDIDATE_SCORER_VERSION] },
    { diagnosticSuite: 'transfer-v1' }, { diagnosticSuite: 'transfer-v1', scorerVersion: SCORER_VERSION },
    { scorerVersion: CANDIDATE_SCORER_VERSION, diagnosticSuite: 'transfer-v2' },
    { scorerVersion: CANDIDATE_SCORER_VERSION, diagnosticSuite: ['transfer-v1'] },
    { scorerVersion: CANDIDATE_SCORER_VERSION, diagnosticSuite: null },
    { scorerVersion: CANDIDATE_SCORER_VERSION, diagnosticSuite: 'transfer-v1', cases: [] },
    { scorerVersion: CANDIDATE_SCORER_VERSION, rubric: {} }
])('rejects implicit, invalid or extra judge settings %j', changes => {
    expect(() => validateRequest({ ...request, judge: { ...judge, ...changes } })).toThrow(invalid);
});

test('matches a sorted compact JSON digest computed outside Node before dispatch', () => {
    const hash = '8f85b88efc940ec1857221c2853f2edf91389f5a5c7d1e596bdaff91ae2280ca';
    expect(intentHash(request)).toBe(hash);
    const reordered = Object.fromEntries(Object.entries(judge).reverse());
    expect(intentHash({ ...request, judge: reordered, queueRequestId: null, dispatchId: null })).toBe(hash);
    for (const change of [{ offset: 1 }, { count: 2 }, { seriesId: request.requestId },
        { requestId: request.seriesId }, { judge: { ...judge, seed: 3 } }]) {
        expect(intentHash({ ...request, ...change })).not.toBe(hash);
    }
});

describe('Core dispatch', () => {
    const at = '2030-01-01T00:00:00.000Z';
    const after = '2030-01-01T00:05:00.000Z';
    const job = {
        id: request.queueRequestId, key: request.requestId, dispatchId: request.dispatchId,
        hosts: [judge.host], kind: 'diagnostic', executor: { mode: 'operator' }, state: 'dispatching',
        notBefore: at, startBefore: after, reservation: { start: at, end: after },
        title: 'Calibration ' + intentHash(request) + ' first slice'
    };

    beforeEach(() => {
        jest.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
        getHeavyWork.mockReset();
    });
    afterEach(() => jest.restoreAllMocks());

    test.each(['dispatching', 'running'])('accepts the exact %s reservation at its start', async state => {
        getHeavyWork.mockResolvedValue({ ...job, state });
        await expect(verifyDispatch(request)).resolves.toBeUndefined();
        expect(getHeavyWork).toHaveBeenCalledWith(request.queueRequestId);
    });

    test('the candidate requires an explicit selector committed in the dispatch title', async () => {
        const candidate = { ...request, judge: { ...judge, scorerVersion: CANDIDATE_SCORER_VERSION } };
        getHeavyWork.mockResolvedValue(job);
        await expect(verifyDispatch(candidate)).rejects.toMatchObject({ code: 'CALIBRATION_DISPATCH_MISMATCH' });
        getHeavyWork.mockResolvedValue({ ...job, title: 'Calibration ' + intentHash(candidate) });
        await expect(verifyDispatch(candidate)).resolves.toBeUndefined();
        await expect(verifyDispatch(request)).rejects.toMatchObject({ code: 'CALIBRATION_DISPATCH_MISMATCH' });
    });

    test('transfer selection belongs to the dispatch identity but never to model settings', async () => {
        const official = { ...request, judge: { ...judge, scorerVersion: CANDIDATE_SCORER_VERSION } };
        const diagnostic = { ...request, judge: { ...official.judge, diagnosticSuite: 'transfer-v1' } };
        expect(executionJudge(diagnostic.judge)).toEqual(judge);
        getHeavyWork.mockResolvedValue({ ...job, title: 'Calibration ' + intentHash(official) });
        await expect(verifyDispatch(diagnostic)).rejects.toMatchObject({ code: 'CALIBRATION_DISPATCH_MISMATCH' });
        getHeavyWork.mockResolvedValue({ ...job, title: 'Calibration ' + intentHash(diagnostic) });
        await expect(verifyDispatch(diagnostic)).resolves.toBeUndefined();
        await expect(verifyDispatch(official)).rejects.toMatchObject({ code: 'CALIBRATION_DISPATCH_MISMATCH' });
    });

    test.each([
        { id: request.dispatchId }, { key: request.seriesId }, { dispatchId: request.queueRequestId },
        { state: 'reserved' }, { state: 'uncertain' }, { state: 'completed' },
        { kind: 'benchmark' }, { executor: { mode: 'automatic' } },
        { hosts: ['http://other.test'] }, { hosts: [judge.host, judge.host] }, { hosts: [] },
        { notBefore: after }, { startBefore: at }, { reservation: null },
        { reservation: { start: after, end: after } }, { reservation: { start: at, end: at } },
        { title: 'Replay ' + intentHash(request) }, { title: 'Calibration ' + intentHash({ ...request, offset: 4 }) }
    ])('rejects a mismatched reservation %j', async change => {
        getHeavyWork.mockResolvedValue({ ...job, ...change });
        await expect(verifyDispatch(request)).rejects.toMatchObject({
            statusCode: 409, code: 'CALIBRATION_DISPATCH_MISMATCH'
        });
    });

    test('refuses malformed input before reading Core and refuses a missing dispatch', async () => {
        await expect(verifyDispatch({ ...request, count: 5 })).rejects.toThrow(invalid);
        expect(getHeavyWork).not.toHaveBeenCalled();
        getHeavyWork.mockResolvedValue(null);
        await expect(verifyDispatch(request)).rejects.toMatchObject({ statusCode: 409 });
    });
});

test('a planned slice binds the physical resources in the dispatched queue receipt', async () => {
    const { fingerprint } = require('../../../../shared/workerContract');
    const proof = { pinFingerprint: 'c'.repeat(64), contractFingerprint: 'd'.repeat(64),
        referenceFingerprint: 'e'.repeat(64), resourceFingerprint: fingerprint(['gpu']), scorerVersion: SCORER_VERSION };
    const body = { ...request, judge: { ...judge, placement: proof } };
    const now = Date.now();
    const start = new Date(now - 1000).toISOString();
    const end = new Date(now + 60000).toISOString();
    const job = { id: body.queueRequestId, dispatchId: body.dispatchId, key: body.requestId,
        title: 'Calibration ' + intentHash(body), state: 'dispatching', kind: 'diagnostic', executor: { mode: 'operator' },
        hosts: [judge.host], notBefore: start, startBefore: end, reservation: { start, end } };
    getHeavyWork.mockResolvedValue({ ...job, resourceIds: ['other-gpu'] });
    await expect(verifyDispatch(body)).rejects.toMatchObject({ code: 'CALIBRATION_DISPATCH_MISMATCH' });
    getHeavyWork.mockResolvedValue({ ...job, resourceIds: ['gpu'] });
    await expect(verifyDispatch(body)).resolves.toBeUndefined();
});
