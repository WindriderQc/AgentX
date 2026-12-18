'use strict';

const { Types } = require('mongoose');
const { fingerprint } = require('../../../../shared/workerContract');
const { isDeepStrictEqual } = require('node:util');
const { getHeavyWork } = require('../../clients/coreHeavyQueue');
const Series = require('../../../models/JudgeCalibrationSeries');
const logger = require('../../../config/logger');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { beginManagedWorkload } = require('./workloadAdmissionLifecycle');
const { resolveReadyJudgeTarget } = require('./judgeReadiness');
const { freezeJudgeConfig } = require('./judgeExecutionContract');
const { reportedJudgeConfig } = require('./judgeCalibrationDiagnostic');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { summarizeAccuracyCalibration } = require('./judgeCalibration');
const { buildAccuracyCalibrationReport, recordAccuracyCalibration, getQualificationRecord,
    loadReferenceSet, currentReferenceFingerprint } = require('./judgeQualification');
const { scoreCalibrationCases } = require('./scoreCalibrationCases');
const { validateRequest, verifyDispatch, intentHash, seriesPattern } = require('./calibrationSeriesRequest');

const PROTOCOL = 'agentx.judge-calibration-series/v1';
const workload = id => 'judge-accuracy-calibration:' + id;
const contractOf = config => qualificationContractFingerprint(buildJudgeQualificationContract(config));
const errorCode = err => /^[A-Z][A-Z0-9_]{1,95}$/.test(err?.code) ? err.code : 'CALIBRATION_FAILED';

function check(ok, code = 'CALIBRATION_SERIES_CONFLICT', statusCode = 409) {
    if (!ok) throw Object.assign(new Error(code), { code, statusCode });
}

function receipt(doc) {
    const { _id, protocol, scorerVersion, referenceFingerprint, contractFingerprint, offset, total, state, steps } = doc;
    return { seriesId: _id, protocol, scorerVersion, referenceFingerprint, contractFingerprint, offset, total, state,
        steps: steps.map(({ requestId, queueRequestId, dispatchId, offset, count, state, runtimeReleased, errorCode }) =>
            ({ requestId, queueRequestId, dispatchId, offset, count, state, runtimeReleased, errorCode,
                workloadId: workload(requestId) })),
        qualificationId: state === 'completed' ? String(doc.publicationId) : null };
}

async function readSeries(id) {
    check(typeof id === 'string' && seriesPattern.test(id), 'CALIBRATION_INVALID_ID', 400);
    const doc = await Series.findById(id, { results: 0 }).lean();
    check(doc, 'CALIBRATION_NOT_FOUND', 404);
    return receipt(doc);
}

// No verdict from a contract failure is usable. Only a released, empty
// attempt after a frozen prefix may be repeated, on a fresh dispatch.
function discardedAttempt(step) {
    return step?.state === 'failed' && step.errorCode === 'JUDGE_EXECUTION_CONTRACT_MISMATCH'
        && step.runtimeReleased === true && step.release?.released === true && !step.resultsFingerprint;
}

async function verifyFailedDispatch(doc) {
    const step = doc.steps.at(-1);
    check(doc.offset > 0 && step?.offset === doc.offset && discardedAttempt(step));
    const job = await getHeavyWork(step.queueRequestId);
    const proof = job?.releaseReceipt;
    check(job?.state === 'failed' && job.id === step.queueRequestId && job.key === step.requestId
        && job.dispatchId === step.dispatchId && proof?.operationId === step.dispatchId && proof.state === 'failed'
        && proof.authority === 'operator-attestation' && proof.confirmation === 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED'
        && /^[0-9a-f]{64}$/.test(proof.receiptSha256), 'CALIBRATION_RELEASE_UNKNOWN');
}

function validateProgress(doc, cases) {
    check(doc.protocol === PROTOCOL && doc.scorerVersion === SCORER_VERSION && doc.total === cases.length
        && doc.referenceFingerprint === currentReferenceFingerprint(), 'CALIBRATION_SUITE_CHANGED');
    check(doc.results.length === doc.offset && doc.offset <= doc.total && doc.results.every((item, i) =>
        item.id === cases[i].id && item.gold_score === cases[i].gold_score && item.category === cases[i].category));
    let n = 0;
    for (const step of doc.steps) {
        check(step.runtimeReleased === true && step.offset === n && Number.isSafeInteger(step.count) && step.count >= 1 && step.count <= 4
            && step.intentHash === intentHash({ ...step, seriesId: doc._id, judge: doc.judge }));
        // A known refusal before the first call consumed no references.
        if (step.state === 'refused' || (n > 0 && discardedAttempt(step))) continue;
        check(step.state === 'completed' && step.release?.released === true
            && step.contractFingerprint === doc.contractFingerprint
            && step.resultsFingerprint === fingerprint(doc.results.slice(n, n + step.count)));
        n += step.count;
    }
    check(n === doc.offset && (!n || (doc.contractFingerprint && contractOf(doc.judgeConfig) === doc.contractFingerprint)));
}

// Publication can be retried by posting the identical final dispatch after a
// lost response or process restart. It never calls the judge a second time.
async function publish(doc) {
    const cases = loadReferenceSet();
    validateProgress(doc, cases);
    check(doc.state === 'publishing' && doc.offset === cases.length && doc.publicationId);
    const { host, model, num_ctx: numCtx } = doc.judgeConfig;
    const summary = summarizeAccuracyCalibration(doc.results, cases.length);
    const report = buildAccuracyCalibrationReport({ host, model, numCtx, summary, results: doc.results, calibrationSet: cases });
    report.judge_config = doc.judgeConfig;
    try {
        await recordAccuracyCalibration(report, { recordId: doc.publicationId });
    } catch (err) {
        if (err.code !== 11000) throw err;
        const saved = await getQualificationRecord(String(doc.publicationId));
        check(saved && saved.qualification_contract_fingerprint === doc.contractFingerprint
            && saved.reference_fingerprint === doc.referenceFingerprint && saved.scorer_version === doc.scorerVersion
            && saved.qualified === report.valid && saved.cases.length === doc.total
            && saved.cases.every((c, i) => c.id === doc.results[i].id && c.judge_score === doc.results[i].judge_score));
    }
    await Series.updateOne({ _id: doc._id, state: 'publishing', publicationId: doc.publicationId }, { $set: { state: 'completed' } });
    return readSeries(doc._id);
}

async function finish(request, status, results, judgeConfig) {
    const { seriesId, requestId, offset, count } = request;
    const set = { state: status.state };
    for (const [key, value] of Object.entries(status)) set['steps.$.' + key] = value;
    const update = { $set: set };
    if (status.state === 'completed') {
        set['steps.$.resultsFingerprint'] = fingerprint(results);
        const end = offset + count;
        const done = end === loadReferenceSet().length;
        Object.assign(set, { offset: end, state: done ? 'publishing' : 'ready', judgeConfig,
            contractFingerprint: status.contractFingerprint, ...(done && { publicationId: new Types.ObjectId() }) });
        update.$push = { results: { $each: results } };
    }
    const doc = await Series.findOneAndUpdate({ _id: seriesId, state: 'running', offset,
        steps: { $elemMatch: { requestId, state: 'running', dispatchId: request.dispatchId } } },
    update, { returnDocument: 'after' }).lean();
    check(doc);
    if (doc.state === 'publishing') await publish(doc);
}

async function execute(request, previousContract, cases) {
    const { judge, requestId } = request;
    let lifecycle, admitting, started, failure, release, config, results, contractFingerprint;
    try {
        await verifyDispatch(request);
        const ready = await resolveReadyJudgeTarget({ host: judge.host, model: judge.model });
        check(ready.ready && ready.target?.host === judge.host && ready.target?.model === judge.model,
            'CALIBRATION_TARGET_UNAVAILABLE');
        const id = workload(requestId);
        admitting = true;
        lifecycle = await beginManagedWorkload(id, { requestId: id, kind: 'judge', hosts: [judge.host] });
        const frozen = await freezeJudgeConfig(judge, { signal: lifecycle.signal });
        config = reportedJudgeConfig(frozen);
        contractFingerprint = contractOf(frozen);
        check(contractFingerprint && contractFingerprint === contractOf(config)
            && (!previousContract || previousContract === contractFingerprint)
            && Object.entries(judge).every(([key, value]) => config[key] === value), 'CALIBRATION_CONTRACT_CHANGED');
        lifecycle.assertActive();
        started = true;
        const scored = await scoreCalibrationCases(cases, { ...frozen, cancelSignal: lifecycle.signal });
        // Persist the JSON representation used by the ordinary HTTP report.
        results = JSON.parse(JSON.stringify(scored));
        lifecycle.assertActive();
        check(results.length === cases.length && results.every((r, i) =>
            r.id === cases[i].id && r.category === cases[i].category && r.gold_score === cases[i].gold_score));
    } catch (err) {
        failure = err;
    }
    const uncertain = err => finish(request, { state: 'uncertain', runtimeReleased: false, errorCode: errorCode(err) });
    if (admitting && !lifecycle && !failure?.admissionRefused) return uncertain(failure);
    if (lifecycle) {
        try {
            if (lifecycle.signal.aborted || failure?.retainAdmission
                || /TERMINALITY_UNKNOWN|INFERENCE_(RECOVERY_REQUIRED|ADMISSION_LOST)/.test(failure?.code || '')) {
                throw failure || new Error('Calibration admission lost');
            }
            release = await lifecycle.complete();
            check(release?.released === true, 'CALIBRATION_RELEASE_UNKNOWN');
        } catch (err) {
            await lifecycle.retainForRecovery(err);
            return uncertain(err);
        }
    }
    if (failure) return finish(request, { state: started ? 'failed' : 'refused',
        runtimeReleased: true, errorCode: errorCode(failure), ...(release && { release }) });
    return finish(request, { state: 'completed', runtimeReleased: true, release, contractFingerprint }, results, config);
}

async function duplicate(doc, request) {
    const step = doc?.steps.find(s => s.requestId === request.requestId);
    check(step && step.intentHash === intentHash(request) && step.dispatchId === request.dispatchId
        && step.queueRequestId === request.queueRequestId);
    if (doc.state === 'publishing' && request.offset + request.count === doc.total) return publish(doc);
    return receipt(doc);
}

async function startSeries(request) {
    validateRequest(request);
    const { seriesId, requestId, queueRequestId, dispatchId, offset, count, judge } = request;
    const cases = loadReferenceSet();
    check(offset + count <= cases.length, 'CALIBRATION_INVALID_RANGE', 400);
    const old = await Series.findById(seriesId).lean();
    if (old?.steps.some(s => s.requestId === requestId)) return duplicate(old, request);
    if (old) {
        check(['ready', 'refused', 'failed'].includes(old.state) && old.offset === offset && old.steps.length < old.total + 16
            && isDeepStrictEqual(old.judge, judge));
        check(!old.steps.some(s => s.queueRequestId === queueRequestId || s.dispatchId === dispatchId));
        validateProgress(old, cases);
        if (old.state === 'failed') await verifyFailedDispatch(old);
    } else check(offset === 0);
    await verifyDispatch(request);
    await Series.createIndexes();
    const step = { requestId, queueRequestId, dispatchId, offset, count, intentHash: intentHash(request),
        state: 'running', runtimeReleased: false };
    let doc;
    try {
        if (old) {
            doc = await Series.findOneAndUpdate({ _id: seriesId, offset, state: old.state,
                ['steps.' + old.steps.length]: { $exists: false } },
                { $set: { state: 'running' }, $push: { steps: step } }, { returnDocument: 'after' }).lean();
        } else {
            doc = (await Series.create({ _id: seriesId, protocol: PROTOCOL, offset, judge, total: cases.length,
                scorerVersion: SCORER_VERSION, referenceFingerprint: currentReferenceFingerprint(),
                state: 'running', results: [], steps: [step] })).toObject();
        }
    } catch (err) {
        if (err.code !== 11000) throw err;
    }
    if (!doc) return duplicate(await Series.findById(seriesId).lean(), request);
    execute(request, doc.contractFingerprint, cases.slice(offset, offset + count))
        .catch(err => logger.error('Judge calibration needs reconciliation', { requestId, code: errorCode(err) }));
    return receipt(doc);
}

module.exports = { startSeries, readSeries, validateProgress };
