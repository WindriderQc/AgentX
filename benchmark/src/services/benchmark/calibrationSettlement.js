'use strict';

const { workloadProof, failedDispatch } = require('./workloadSettlement');

const UNKNOWN = 'JUDGE_INFERENCE_TERMINALITY_UNKNOWN';
const workload = id => 'judge-accuracy-calibration:' + id;
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const present = value => typeof value === 'string' && value.length > 0;

function requireRelease(ok) {
    if (!ok) throw Object.assign(new Error('CALIBRATION_RELEASE_UNKNOWN'), {
        code: 'CALIBRATION_RELEASE_UNKNOWN', statusCode: 409
    });
}

async function lateRelease(step, host) {
    const { release } = await workloadProof(workload(step.requestId), host, 'judge', requireRelease);
    return release;
}

function closedDispatch(step, host) {
    return failedDispatch(step, host, step.errorCode === UNKNOWN ? 'Calibration ' : null, requireRelease);
}

function discardedAttempt(step) {
    if (step?.state !== 'failed' || step.runtimeReleased !== true || step.release?.released !== true
        || step.resultsFingerprint != null) return false;
    if (step.errorCode === 'JUDGE_EXECUTION_CONTRACT_MISMATCH') return !step.settlement;
    return step.errorCode === UNKNOWN && step.release.workloadId === workload(step.requestId)
        && present(step.release.admissionId) && step.release.admissionId === step.settlement?.admissionId
        && present(step.release.generation) && present(step.release.recoveryId)
        && digest(step.settlement.receiptSha256);
}

module.exports = { UNKNOWN, workload, closedDispatch, lateRelease, discardedAttempt };
