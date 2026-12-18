'use strict';

const Replay = require('../../../models/BenchmarkGradeReplay');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');
const { assessJudgeCategories } = require('./judgeQualification');

const CONTROL_PURPOSE = 'numeric-blind-qualification-v2';

// The blind rubric has an extra, scoped requirement. Its verdict can never
// grant ordinary math qualification or invalidate unrelated categories.
async function blindStatus(qualificationId, qualificationFingerprint) {
    const { suiteFingerprint, passesBlindControls } = require('./blindQualificationControls');
    const unknown = { status: 'missing', suiteFingerprint, requestId: null };
    if (!qualificationId || !qualificationFingerprint) return unknown;
    const job = await Replay.findOne({
        purpose: CONTROL_PURPOSE, qualificationId, qualificationFingerprint, scorerVersion: SCORER_VERSION,
        state: 'completed', runtimeReleased: true
    }).sort({ finishedAt: -1, _id: -1 }).lean();
    if (!job) return unknown;
    const { intentHash } = require('./gradeReplayRequest');
    const evidence = { ...unknown, requestId: job._id, finishedAt: job.finishedAt };
    const contract = job.qualificationContract;
    if (job.sources?.length !== 0 || job.intentHash !== intentHash(job) || !job.release?.released
        || qualificationContractFingerprint(contract) !== qualificationFingerprint
        || job.controls?.suiteFingerprint !== suiteFingerprint) return { ...evidence, status: 'stale' };
    const { math } = await assessJudgeCategories({
        host: job.judgeHost, model: job.judgeModel, qualification_contract: contract
    }, ['math']);
    if (math?.status !== 'validated' || math.record_id !== qualificationId) return { ...evidence, status: 'stale' };
    return { ...evidence, status: passesBlindControls(job.controls, qualificationFingerprint) ? 'qualified' : 'failed' };
}

async function currentBlindQualification(id, fingerprint) {
    const result = await blindStatus(id, fingerprint);
    return result.status === 'qualified' ? result.requestId : null;
}

module.exports = { CONTROL_PURPOSE, blindStatus, currentBlindQualification };
