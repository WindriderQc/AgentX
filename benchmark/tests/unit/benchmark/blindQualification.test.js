'use strict';

const Replay = require('../../../models/BenchmarkGradeReplay');
const { blindStatus, currentBlindQualification, CONTROL_PURPOSE } = require('../../../src/services/benchmark/blindQualification');
const { intentHash } = require('../../../src/services/benchmark/gradeReplayRequest');
const { assessJudgeCategories } = require('../../../src/services/benchmark/judgeQualification');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');

jest.mock('../../../src/services/benchmark/judgeQualification', () => ({ assessJudgeCategories: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeQualificationContract', () => ({
    qualificationContractFingerprint: contract => contract?.key
}));
jest.mock('../../../src/services/benchmark/blindQualificationControls', () => ({
    suiteFingerprint: 'suite',
    passesBlindControls: (c, fp) => c.passed && c.qualificationFingerprint === fp
}));

const id = 'a'.repeat(24), fp = 'b'.repeat(64);
let job;
beforeEach(() => {
    job = { _id: 'blind-reading', qualificationId: id, qualificationFingerprint: fp, sources: [],
        scorerVersion: SCORER_VERSION, purpose: CONTROL_PURPOSE, qualificationContract: { key: fp },
        judgeModel: 'unit', judgeHost: 'local', release: { released: true },
        controls: { suiteFingerprint: 'suite', passed: true, qualificationFingerprint: fp } };
    job.intentHash = intentHash(job);
    jest.spyOn(Replay, 'findOne').mockImplementation(() => ({
        sort: order => {
            expect(order).toEqual({ finishedAt: -1, _id: -1 });
            return { lean: async () => job };
        }
    }));
    assessJudgeCategories.mockResolvedValue({ math: { record_id: id, status: 'validated' } });
});
afterEach(() => jest.restoreAllMocks());

test('only the latest released control with the same math identity can authorize proof', async () => {
    expect(await currentBlindQualification(id, fp)).toEqual(job._id);
    expect(Replay.findOne).toHaveBeenCalledWith({ scorerVersion: SCORER_VERSION, purpose: CONTROL_PURPOSE,
        state: 'completed', runtimeReleased: true, qualificationId: id, qualificationFingerprint: fp });
    job.controls.passed = false;
    expect(await blindStatus(id, fp)).toMatchObject({ status: 'failed' });
    expect(await currentBlindQualification(id, fp)).toBeNull();
});

test.each([
    () => { job = null; },
    () => { job.controls.suiteFingerprint = 'old'; },
    () => { job.qualificationContract = null; },
    () => { job.intentHash = 'other'; },
    () => { job.controls.qualificationFingerprint = 'other'; },
    () => { job.release.released = false; },
    () => { assessJudgeCategories.mockResolvedValue({ math: { status: 'unqualified', record_id: id } }); },
    () => { assessJudgeCategories.mockResolvedValue({ math: { status: 'validated', record_id: 'other' } }); }
])('excludes stale or absent qualification %#', async change => {
    change();
    expect(await currentBlindQualification(id, fp)).toBeNull();
});

test('reading a historical proof checks both the original and the renewed decision', async () => {
    const renewed = { ...job, _id: 'renewed', qualificationId: 'c'.repeat(24) };
    renewed.intentHash = intentHash(renewed);
    assessJudgeCategories.mockResolvedValue({ math: { record_id: renewed.qualificationId, status: 'validated' } });
    Replay.findOne.mockImplementation(filter => ({ sort: () => ({ lean: async () => filter._id ? job : renewed }) }));
    expect(await currentBlindQualification(id, fp, job._id)).toBe(job._id);
    renewed.controls = { ...renewed.controls, passed: false };
    expect(await currentBlindQualification(id, fp, job._id)).toBeNull();
    renewed.controls.passed = true;
    job.controls.passed = false;
    expect(await currentBlindQualification(id, fp, job._id)).toBeNull();
});
