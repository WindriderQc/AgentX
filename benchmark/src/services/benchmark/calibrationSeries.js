'use strict';

const { Types } = require('mongoose');
const { canonicalSha256Digest } = require('../../../../shared/artifactIdentity');
const { fingerprint } = require('../../../../shared/workerContract');
const { isDeepStrictEqual } = require('node:util');
const { UNKNOWN, workload, closedDispatch, lateRelease, discardedAttempt } = require('./calibrationSettlement');
const Series = require('../../../models/JudgeCalibrationSeries');
const logger = require('../../../config/logger');
const { CANDIDATE_SCORER_VERSION, withCandidateRubric } = require('../scoring/candidateRubric');
const { beginManagedWorkload } = require('./workloadAdmissionLifecycle');
const { resolveReadyJudgeTarget } = require('./judgeReadiness');
const { freezeJudgeConfig } = require('./judgeExecutionContract');
const { reportedJudgeConfig } = require('./judgeCalibrationDiagnostic');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { summarizeAccuracyCalibration, isAccuracyCalibrationValid } = require('./judgeCalibration');
const { buildAccuracyCalibrationReport, recordAccuracyCalibration, getQualificationRecord,
    loadReferenceSet, referenceSetFingerprint } = require('./judgeQualification');
const { suiteFor, diagnosticReport } = require('./calibrationDiagnosticSuite');
const { warmupModel } = require('./modelWarmup');
const { enterJudgeInference, judgeRequestIdentity } = require('../scoring/judgeRequestIdentity');
const { scoreCalibrationCases } = require('./scoreCalibrationCases');
const { validateRequest, verifyDispatch, intentHash, seriesPattern, seriesScorerVersion, executionJudge } =
    require('./calibrationSeriesRequest');

const PROTOCOL = 'agentx.judge-calibration-series/v1';
const contractOf = config => qualificationContractFingerprint(buildJudgeQualificationContract(config));
const errorCode = err => /^[A-Z][A-Z0-9_]{1,95}$/.test(err?.code) ? err.code : 'CALIBRATION_FAILED';

function check(ok, code = 'CALIBRATION_SERIES_CONFLICT', statusCode = 409) {
    if (!ok) throw Object.assign(new Error(code), { code, statusCode });
}

function receipt(doc) {
    const { _id, protocol, scorerVersion, referenceFingerprint, contractFingerprint, offset, total, state, steps } = doc;
    const diagnosticSuite = doc.judge?.diagnosticSuite;
    if (diagnosticSuite) check(!doc.publicationId && (state !== 'completed' || steps.at(-1)?.diagnostic));
    return { seriesId: _id, protocol, scorerVersion, referenceFingerprint, contractFingerprint, offset, total, state,
        steps: steps.map(({ requestId, queueRequestId, dispatchId, offset, count, state, runtimeReleased, errorCode, settlement }) =>
            ({ requestId, queueRequestId, dispatchId, offset, count, state, runtimeReleased, errorCode,
                workloadId: workload(requestId), ...(settlement && { settlement }) })),
        ...(diagnosticSuite && { diagnosticSuite }),
        ...(diagnosticSuite && state === 'completed' && { diagnostic: steps.at(-1).diagnostic }),
        qualificationId: state === 'completed' && doc.publicationId ? String(doc.publicationId) : null };
}

async function readSeries(id) {
    check(typeof id === 'string' && seriesPattern.test(id), 'CALIBRATION_INVALID_ID', 400);
    const doc = await Series.findById(id, { results: 0 }).lean();
    check(doc, 'CALIBRATION_NOT_FOUND', 404);
    return receipt(doc);
}

// Reconciliation is an explicit, inference-free operation on the exact
// interrupted request. A duplicate launch continues to be observation only.
async function reconcileSeries(request) {
    validateRequest(request);
    const { seriesId, requestId, queueRequestId, dispatchId, offset, judge } = request;
    const doc = await Series.findById(seriesId).lean();
    check(doc, 'CALIBRATION_NOT_FOUND', 404);
    const index = doc.steps.findIndex(s => s.requestId === requestId);
    const step = doc.steps[index];
    check(step && step.intentHash === intentHash(request) && step.dispatchId === dispatchId
        && step.queueRequestId === queueRequestId && step.errorCode === UNKNOWN
        && isDeepStrictEqual(doc.judge, judge));
    if (discardedAttempt(step)) return receipt(doc);
    check(doc.state === 'uncertain' && index === doc.steps.length - 1 && offset > 0
        && doc.offset === offset && step.offset === offset && step.count === request.count
        && offset + step.count <= doc.total && !doc.publicationId && step.state === 'uncertain'
        && step.runtimeReleased === false && !step.release && !step.settlement && step.resultsFingerprint == null);
    validateProgress({ ...doc, steps: doc.steps.slice(0, index) }, suiteFor(judge).cases);
    const receiptSha256 = await closedDispatch(step, judge.host);
    const release = await lateRelease(step, judge.host);
    const settlement = { admissionId: release.admissionId, receiptSha256 };
    // Only replace the still-empty tail. No offset, result or contract writes.
    const settled = { ...step, state: 'failed', runtimeReleased: true, release, settlement };
    const path = 'steps.' + index;
    const updated = await Series.findOneAndUpdate({
        _id: seriesId, state: 'uncertain', offset, contractFingerprint: doc.contractFingerprint,
        updatedAt: doc.updatedAt, results: { $size: offset }, [path]: step,
        ['steps.' + (index + 1)]: { $exists: false }, publicationId: null
    }, { $set: { state: 'failed', [path]: settled } }, { returnDocument: 'after' }).lean();
    if (updated) return receipt(updated);
    const raced = await Series.findById(seriesId, { results: 0 }).lean();
    check(isDeepStrictEqual(raced?.steps[index], settled));
    return receipt(raced);
}

async function verifyFailedDispatch(doc) {
    const step = doc.steps.at(-1);
    check(doc.offset > 0 && step?.offset === doc.offset && discardedAttempt(step));
    await closedDispatch(step, doc.judge.host);
}

function validateProgress(doc, cases) {
    check(doc.protocol === PROTOCOL && doc.scorerVersion && doc.scorerVersion === seriesScorerVersion(doc.judge)
        && doc.total === cases.length
        && doc.referenceFingerprint === referenceSetFingerprint(cases), 'CALIBRATION_SUITE_CHANGED');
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
    check(!Object.hasOwn(doc.judge, 'diagnosticSuite'));
    const cases = loadReferenceSet();
    validateProgress(doc, cases);
    check(doc.state === 'publishing' && doc.offset === cases.length && doc.publicationId);
    const { host, model, num_ctx: numCtx } = doc.judgeConfig;
    const summary = summarizeAccuracyCalibration(doc.results, cases.length);
    const report = buildAccuracyCalibrationReport({ host, model, numCtx, summary, results: doc.results, calibrationSet: cases });
    report.scorer_version = doc.scorerVersion;
    report.judge_config = doc.judgeConfig;
    try {
        await recordAccuracyCalibration(report, { recordId: doc.publicationId });
    } catch (err) {
        if (err.code !== 11000) throw err;
        const saved = await getQualificationRecord(String(doc.publicationId));
        // An acknowledgement can be lost across an upgrade. Check an existing
        // verdict against the decision rule used when it was first written.
        const expected = saved?.metrics?.qualification_counts ? report.valid
            : isAccuracyCalibrationValid({ ...summary, qualification_counts: undefined });
        check(saved && saved.qualification_contract_fingerprint === doc.contractFingerprint
            && saved.reference_fingerprint === doc.referenceFingerprint && saved.scorer_version === doc.scorerVersion
            && saved.qualified === expected && saved.cases.length === doc.total
            && saved.cases.every((c, i) => c.id === doc.results[i].id && c.judge_score === doc.results[i].judge_score));
    }
    await Series.updateOne({ _id: doc._id, state: 'publishing', publicationId: doc.publicationId }, { $set: { state: 'completed' } });
    return readSeries(doc._id);
}

async function finish(request, status, results, judgeConfig, running) {
    const { seriesId, requestId, offset, count } = request;
    const set = { state: status.state };
    for (const [key, value] of Object.entries(status)) set['steps.$.' + key] = value;
    const update = { $set: set };
    if (status.state === 'completed') {
        set['steps.$.resultsFingerprint'] = fingerprint(results);
        const end = offset + count;
        const done = end === running.total;
        const diagnostic = done && running.judge.diagnosticSuite;
        Object.assign(set, { offset: end, state: done ? 'publishing' : 'ready', judgeConfig,
            contractFingerprint: status.contractFingerprint });
        if (diagnostic) {
            // Commit the redacted diagnostic, cursor, scores and release in
            // the same fenced write. No publication or qualification ID.
            set.state = 'completed';
            set['steps.$.diagnostic'] = diagnosticReport([...running.results, ...results], running.total);
        } else if (done) set.publicationId = new Types.ObjectId();
        update.$push = { results: { $each: results } };
    }
    const doc = await Series.findOneAndUpdate({ _id: seriesId, state: 'running', offset,
        steps: { $elemMatch: { requestId, state: 'running', dispatchId: request.dispatchId } } },
    update, { returnDocument: 'after' }).lean();
    check(doc);
    if (doc.state === 'publishing') await publish(doc);
}

// Only the first dispatch after a settled interruption separates cold
// loading from the verdict deadline. The warmup never enters the results.
async function warmResumedJudge(judge, lifecycle) {
    const config = { host: judge.host, cancelSignal: lifecycle.signal };
    const turn = await enterJudgeInference(config);
    try {
        lifecycle.assertActive();
        const claimIdentity = judgeRequestIdentity(config);
        check(claimIdentity.workloadAdmissionId && claimIdentity.workloadGeneration, 'CALIBRATION_ADMISSION_LOST');
        await warmupModel(judge.host, judge.model, {
            strict: true, preUnloadOthers: false, coldOnly: true, num_ctx: judge.num_ctx,
            claimIdentity, signal: lifecycle.signal, assertClaimActive: () => lifecycle.assertActive()
        });
        lifecycle.assertActive();
    } finally {
        turn.release();
    }
}

async function execute(request, doc, cases, resumed) {
    const { requestId } = request;
    const { scorerVersion, contractFingerprint: previousContract } = doc;
    const judge = executionJudge(doc.judge);
    let lifecycle, admitting, started, failure, release, config, results, contractFingerprint;
    try {
        await verifyDispatch(request);
        check(isDeepStrictEqual(doc.judge, request.judge) && scorerVersion === seriesScorerVersion(doc.judge),
            'CALIBRATION_SUITE_CHANGED');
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
        // A placement preview makes no claim. Recheck it inside the native
        // admission, including on the first slice before a series has results.
        const proof = doc.judge.placement;
        let pinnedJudge = false;
        if (proof) {
            check(proof.contractFingerprint === contractFingerprint && proof.referenceFingerprint === doc.referenceFingerprint
                && proof.referenceFingerprint === suiteFor(doc.judge).referenceFingerprint, 'CALIBRATION_PLACEMENT_CHANGED');
            const { checkPlacementPin } = require('./calibrationPlacementInventory');
            const pin = await checkPlacementPin(judge.host, judge.model,
                frozen.execution_contract.artifact.digest, judge.num_ctx, proof.resourceFingerprint);
            check(fingerprint(pin) === proof.pinFingerprint, 'CALIBRATION_PLACEMENT_CHANGED');
            pinnedJudge = pin && pin.digest === canonicalSha256Digest(frozen.execution_contract.artifact.digest);
        }
        lifecycle.assertActive();
        if (resumed && !pinnedJudge) await warmResumedJudge(frozen, lifecycle);
        started = true;
        const score = () => scoreCalibrationCases(cases, { ...frozen, cancelSignal: lifecycle.signal });
        const scored = await (scorerVersion === CANDIDATE_SCORER_VERSION ? withCandidateRubric(score) : score());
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
    return finish(request, { state: 'completed', runtimeReleased: true, release, contractFingerprint }, results, config, doc);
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
    const { cases, referenceFingerprint } = suiteFor(judge);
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
                scorerVersion: seriesScorerVersion(judge), referenceFingerprint,
                state: 'running', results: [], steps: [step] })).toObject();
        }
    } catch (err) {
        if (err.code !== 11000) throw err;
    }
    if (!doc) return duplicate(await Series.findById(seriesId).lean(), request);
    const resumed = old?.state === 'failed' && Boolean(old.steps.at(-1).settlement);
    execute(request, doc, cases.slice(offset, offset + count), resumed)
        .catch(err => logger.error('Judge calibration needs reconciliation', { requestId, code: errorCode(err) }));
    return receipt(doc);
}

module.exports = { startSeries, readSeries, reconcileSeries, validateProgress };
