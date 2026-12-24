'use strict';

const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { listQualifications, getQualificationRecord, assessJudgeCategories } = require('../../../src/services/benchmark/judgeQualification');
const { judgeFor } = require('../../../src/services/benchmark/gradeReplayRequest');

jest.mock('../../../src/services/benchmark/judgeQualification', () => ({
    listQualifications: jest.fn(), getQualificationRecord: jest.fn(), assessJudgeCategories: jest.fn()
}));
jest.mock('../../../src/services/benchmark/judgeQualificationContract', () => ({
    buildJudgeQualificationContract: config => config.contract, qualificationContractFingerprint: contract => contract.key
}));

const config = { model: 'grader', host: 'local', contract: { key: 'exact' } };
const request = { qualificationId: 'passed', qualificationFingerprint: 'exact', scorerVersion: SCORER_VERSION,
    sources: [{ model: 'candidate' }] };
const record = { id: 'passed', judge_model: config.model, judge_host: config.host, judge_config: config,
    qualification_contract_fingerprint: 'exact', qualified: true, failed: [], reference_fingerprint: 'reference',
    reference_source: 'authored_calibration_set', scorer_version: SCORER_VERSION };
const latest = { ...record, id: 'incomplete', qualified: false, failed: ['incomplete'],
    current: { status: 'qualified', decisive_record_id: 'passed' } };
const registry = { reference_fingerprint: 'reference', records: [latest] };

beforeEach(() => {
    jest.clearAllMocks();
    listQualifications.mockResolvedValue(registry);
    getQualificationRecord.mockResolvedValue(record);
    assessJudgeCategories.mockResolvedValue({ math: { status: 'validated', record_id: 'passed' } });
});

test('an interrupted recalibration keeps the precise active qualification and category check', async () => {
    await expect(judgeFor(request, ['math'])).resolves.toEqual(config);
    expect(getQualificationRecord).toHaveBeenCalledWith('passed');
    expect(assessJudgeCategories).toHaveBeenCalledTimes(1);
    await expect(judgeFor(request, ['coding'])).rejects.toThrow('REPLAY_CATEGORY_NOT_VALIDATED');
    await expect(judgeFor({ ...request, qualificationId: latest.id })).rejects.toThrow('REPLAY_NOT_QUALIFIED');
});

test.each([null, { qualified: false }, { failed: ['attention'] }, { judge_host: 'other' },
    { scorer_version: 'different' }, { qualification_contract_fingerprint: 'different' },
    { reference_fingerprint: 'different' }, { id: 'older' }])('rejects missing or mismatched decisive evidence %j', async change => {
    getQualificationRecord.mockResolvedValue(change && { ...record, ...change });
    await expect(judgeFor(request)).rejects.toThrow('REPLAY_NOT_QUALIFIED');
});

test.each(['qualified', 'unqualified'])('a new decisive record (%s) prevents use of a stale dispatch ID', async status => {
    listQualifications.mockResolvedValue({ ...registry, records: [{ ...record, id: 'later',
        current: { status, decisive_record_id: 'later' } }] });
    await expect(judgeFor(request)).rejects.toThrow('REPLAY_NOT_QUALIFIED');
    expect(getQualificationRecord).not.toHaveBeenCalled();
});
