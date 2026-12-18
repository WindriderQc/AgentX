'use strict';

const Replay = require('../../../models/BenchmarkGradeReplay');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');
const { assessJudgeCategories } = require('./judgeQualification');

const CONTROL_PURPOSE = 'numeric-blind-qualification-v2';

// The blind rubric has an extra, scoped requirement. Its verdict can never
// grant ordinary math qualification or invalidate unrelated categories.
async function blindStatus(qualificationId, qualificationFingerprint, recordedId = null) {
    const { suiteFingerprint, passesBlindControls } = require('./blindQualificationControls');
    const unknown = { status: 'missing', suiteFingerprint, requestId: null };
    if (!qualificationId || !qualificationFingerprint) return unknown;
    const job = await Replay.findOne({
        purpose: CONTROL_PURPOSE, qualificationId, qualificationFingerprint, scorerVersion: SCORER_VERSION,
        state: 'completed', runtimeReleased: true, ...(recordedId ? { _id: recordedId } : {})
    }).sort({ finishedAt: -1, _id: -1 }).lean();
    if (!job) return unknown;
    const { intentHash, verifiedRestoration } = require('./gradeReplayRequest');
    const evidence = { ...unknown, requestId: job._id, finishedAt: job.finishedAt };
    const contract = job.qualificationContract;
    if (!verifiedRestoration(job) || job.sources?.length !== 0 || job.intentHash !== intentHash(job) || !job.release?.released
        || qualificationContractFingerprint(contract) !== qualificationFingerprint
        || job.controls?.suiteFingerprint !== suiteFingerprint) return { ...evidence, status: 'stale' };
    const { math } = await assessJudgeCategories({
        host: job.judgeHost, model: job.judgeModel, qualification_contract: contract
    }, ['math']);
    if (math?.status !== 'validated' || !math.record_id || (!recordedId && math.record_id !== qualificationId)) {
        return { ...evidence, status: 'stale' };
    }
    if (!passesBlindControls(job.controls, qualificationFingerprint)) return { ...evidence, status: 'failed' };
    // A successful renewal of the identical judge preserves the old receipt.
    // Both that receipt and the current decision must pass. This branch is
    // read-only and cannot authorize a new inference on an older identity.
    if (recordedId) {
        const active = await blindStatus(math.record_id, qualificationFingerprint);
        if (active.status !== 'qualified') return { ...evidence, status: 'stale' };
    }
    return { ...evidence, status: 'qualified' };
}

async function currentBlindQualification(id, fingerprint, recordedId = null) {
    if (recordedId !== null && (typeof recordedId !== 'string' || !recordedId)) return null;
    const result = await blindStatus(id, fingerprint, recordedId);
    return result.status === 'qualified' ? result.requestId : null;
}

module.exports = { CONTROL_PURPOSE, blindStatus, currentBlindQualification };
