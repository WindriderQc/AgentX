'use strict';

const { isDeepStrictEqual } = require('node:util');
const Replay = require('../../../models/BenchmarkGradeReplay');
const { check, validateRequest, intentHash } = require('./gradeReplayRequest');
const { workloadProof, failedDispatch } = require('./workloadSettlement');

const workload = id => 'grade-replay:' + id;
const errorCode = 'WORKLOAD_ADMISSION_RELEASE_RECONCILIATION_PENDING';
const requireRelease = ok => check(ok, 'REPLAY_RELEASE_UNKNOWN', 409);

async function proofFor(doc) {
    const id = workload(doc._id);
    const receiptSha256 = await failedDispatch({ ...doc, requestId: doc._id }, doc.judgeHost, 'Replay ', requireRelease);
    const { record, release } = await workloadProof(id, doc.judgeHost, 'benchmark', requireRelease);
    const terminal = record.compensationReceipt;
    const native = record.releaseReceipt;
    requireRelease(native.recoveryReceipt.workloadId === id
        && typeof native.recoveryGeneration === 'string' && native.recoveryGeneration.length > 0
        && terminal?.contract === 'agentx.authority-workload-terminal/v1'
        && terminal.event === 'managed-workload-complete' && terminal.workloadId === id
        && terminal.authorityGuardId === String(record._id) && Number.isFinite(Date.parse(terminal.verifiedAt)));
    return { release, settlement: { admissionId: release.admissionId, receiptSha256 } };
}

// An interrupted worker never persisted its grades or its claim snapshot.
// Keep that attempt failed, even when the two independent release proofs arrive.
async function settleReplay(request) {
    validateRequest(request);
    check(request.temporaryJudge && !request.purpose);
    const { requestId: _id, queueRequestId, dispatchId } = request;
    const identity = { _id, queueRequestId, dispatchId, intentHash: intentHash(request) };
    const doc = await Replay.findOne(identity).lean();
    check(doc && doc.intentHash === intentHash(doc), 'REPLAY_ID_CONFLICT', 409);
    requireRelease(doc.errorCode === errorCode && doc.finishedAt && !doc.purpose
        && doc.grades?.length === 0 && !doc.controls && !doc.qualificationContract && !doc.restoration);
    const reservations = doc.sources.map(s => [s.resultId, doc.scorerVersion, doc.qualificationFingerprint].join('/'));
    if (doc.state !== 'failed') {
        requireRelease(doc.state === 'uncertain' && doc.runtimeReleased === false
            && !doc.settlement && !doc.release && isDeepStrictEqual(doc.reservations, reservations));
    }

    const proof = await proofFor(doc);
    const empty = { ...identity, errorCode, finishedAt: doc.finishedAt, grades: { $size: 0 },
        purpose: null, controls: null, qualificationContract: null, restoration: null };
    if (doc.state === 'uncertain') {
        const updated = await Replay.findOneAndUpdate({
            ...empty, state: 'uncertain', runtimeReleased: false, reservations,
            updatedAt: doc.updatedAt, release: null, settlement: null
        }, {
            $set: { state: 'failed', runtimeReleased: true, ...proof }, $unset: { reservations: 1 }
        }, { returnDocument: 'after' }).lean();
        if (updated) return updated;
    }
    // A concurrent call may already have committed exactly this settlement.
    const prior = await Replay.findOne({ ...empty, state: 'failed', runtimeReleased: true,
        reservations: { $exists: false } }).lean();
    requireRelease(prior && isDeepStrictEqual(prior.settlement, proof.settlement)
        && isDeepStrictEqual(prior.release, proof.release));
    return prior;
}

module.exports = { workload, settleReplay };
