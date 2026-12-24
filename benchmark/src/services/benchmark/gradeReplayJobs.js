'use strict';

const Replay = require('../../../models/BenchmarkGradeReplay');
const Result = require('../../../models/BenchmarkResult');
const Batch = require('../../../models/BenchmarkBatch');
const Prompt = require('../../../models/BenchmarkPrompt');
const logger = require('../../../config/logger');
const { resolveBatchAdmissionScope } = require('./batchAdmissionScope');
const { beginManagedWorkload } = require('./workloadAdmissionLifecycle');
const { getQualificationRecord } = require('./judgeQualification');
const { resolveReadyJudgeTarget } = require('./judgeReadiness');
const { freezeJudgeConfig } = require('./judgeExecutionContract');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { validateSource, replayGrade } = require('./gradeReplay');
const { REASONING_PURPOSE, sourceFingerprint } = require('./numericReasoningReplay');
const { CANDIDATE_SCORER_VERSION, withCandidateRubric } = require('../scoring/candidateRubric');
const { CONTROL_PURPOSE, currentBlindQualification } = require('./blindQualification');
const { check, validateRequest, intentHash, verifyDispatch, judgeFor } = require('./gradeReplayRequest');

const { replayJudgeProfile } = require('./replayJudgeProfile');
const { claimReplayJudge } = require('./replayJudgeClaim');

const { workload, settleReplay } = require('./gradeReplaySettlement');
const errorCode = err => /^[A-Z][A-Z0-9_]{1,95}$/.test(err?.code) ? err.code : 'REPLAY_FAILED';

// Never persist or return free-form judge errors or a rejected score.
// The same allowlist protects old receipts and newly recorded rejections.
const REJECTION_REASONS = new Set(['attention_failed', 'attention_missing', 'invalid_score']);
function rejection(rejected, rejectionReason) {
    return REJECTION_REASONS.has(rejectionReason) ? { rejected, rejectionReason } : { rejected };
}

function receipt(doc) {
    const { _id, queueRequestId, dispatchId, scorerVersion, qualificationId, qualificationFingerprint,
        state, runtimeReleased, sources, grades, errorCode: code } = doc;
    return {
        requestId: _id, queueRequestId, dispatchId, scorerVersion, qualificationId, qualificationFingerprint,
        ...(doc.temporaryJudge && { temporaryJudge: doc.temporaryJudge }),
        ...(state === 'failed' && doc.settlement && { settlement: {
            admissionId: doc.settlement.admissionId, receiptSha256: doc.settlement.receiptSha256
        } }),
        ...(doc.restoration && { restoration: doc.restoration }),
        ...(doc.purpose && { purpose: doc.purpose }),
        state, runtimeReleased, workloadId: workload(_id), errorCode: code || null,
        ...(doc.controls && { blindQualification: {
            passed: require('./blindQualificationControls').passesBlindControls(doc.controls, doc.qualificationFingerprint, doc.scorerVersion),
            suiteFingerprint: doc.controls.suiteFingerprint, readings: doc.controls.readings
        } }),
        sourceIds: sources.map(s => s.resultId),
        grades: ['completed', 'partial'].includes(state) ? grades.map(({ resultId, promptId, responseSha256, score, rejected, rejectionReason }) =>
            ({ resultId, promptId, responseSha256, ...(rejected ? rejection(rejected, rejectionReason) : {
                quality_score: score.quality_score, scoring_method: score.scoring_method
            }) })) : []
    };
}

async function loadInputs({ sources, scorerVersion, qualificationFingerprint, purpose }) {
    if (purpose === CONTROL_PURPOSE) return [];
    const read = async (model, key) => {
        const rows = await model.find({ _id: { $in: sources.map(s => s[key]) } }).lean();
        return new Map(rows.map(row => [String(row._id), row]));
    };
    const [rows, prompts, batches] = await Promise.all([
        read(Result, 'resultId'), read(Prompt, 'promptId'), read(Batch, 'batchId')
    ]);
    const reasoning = purpose === REASONING_PURPOSE;
    const historical = new Map();
    if (reasoning && [...rows.values()].some(row => row.scorer_version !== scorerVersion)) {
        const { currentReplays } = require('./currentReplays');
        for (const { id, fields } of await currentReplays([...rows.keys()])) historical.set(String(id), fields);
    }
    return sources.map(source => {
        const row = rows.get(source.resultId);
        const input = { source, scorerVersion, qualificationFingerprint, row,
            prompt: prompts.get(source.promptId), batch: batches.get(source.batchId) };
        if (reasoning) {
            input.purpose = purpose;
            input.base = row?.scorer_version === scorerVersion ? row : historical.get(source.resultId);
        }
        validateSource(input);
        return input;
    });
}

async function finish(request, fields) {
    const update = { $set: { finishedAt: new Date(), ...fields } };
    if (fields.state === 'refused') update.$unset = { reservations: 1 };
    const result = await Replay.updateOne({ _id: request.requestId, state: 'running',
        dispatchId: request.dispatchId, intentHash: intentHash(request) }, update);
    check(result.matchedCount === 1, 'REPLAY_WRITE_UNCERTAIN', 503);
}

// Commit the grades together only after Core proves release. A crash cannot
// turn "running" into an invitation to send the inference a second time.
async function execute(request) {
    const id = workload(request.requestId);
    let claim, restoration;
    let lifecycle, release, failure, contract, controls, started = false, admitting = false;
    const grades = [];
    try {
        const inputs = await loadInputs(request);
        const categories = [...new Set(inputs.flatMap(i => [i.row.prompt_category, i.row.scoring_type]).filter(Boolean))];
        const calibrating = request.purpose === CONTROL_PURPOSE;
        const needsBlind = request.purpose === REASONING_PURPOSE || inputs.some(i => {
            const { needsProof, isNumeric } = require('./numericAssessment');
            return isNumeric(i.row) && needsProof(i.row);
        });
        if (calibrating) categories.push('math');
        const config = await judgeFor(request, categories);
        const proofId = () => currentBlindQualification(request.qualificationId, request.qualificationFingerprint);
        const blindQualification = needsBlind && await proofId();
        check(!needsBlind || blindQualification, 'REPLAY_BLIND_QUALIFICATION_REQUIRED', 409);
        await verifyDispatch(request, config.host);
        const readiness = await resolveReadyJudgeTarget({ host: config.host, model: config.model });
        check(readiness.ready, 'REPLAY_JUDGE_UNAVAILABLE', 409);
        const scope = await resolveBatchAdmissionScope([], config);
        let profile;
        if (request.temporaryJudge) {
            check(scope.kind === 'benchmark' && scope.hosts.length === 1 && scope.hosts[0] === config.host
                && scope.sharedHosts.length === 0, 'REPLAY_EXCLUSIVE_HOST_REQUIRED', 409);
            const { seriesId, profileFingerprint } = request.temporaryJudge;
            profile = await replayJudgeProfile(seriesId);
            check(profile.seriesId === seriesId && profile.profileFingerprint === profileFingerprint
                && profile.slotFree === true && profile.state === 'completed'
                && profile.qualificationId === request.qualificationId
                && profile.contractFingerprint === request.qualificationFingerprint
                && profile.host === config.host && profile.model === config.model && profile.contextSize === config.num_ctx,
            'REPLAY_JUDGE_PROFILE_CHANGED', 409);
        } else {
            check(scope.hosts.length === 1 && scope.sharedHosts[0] === config.host, 'REPLAY_SHARED_HOST_REQUIRED', 409);
        }
        admitting = true;
        lifecycle = await beginManagedWorkload(id, { ...scope, requestId: id });
        if (profile) {
            check(lifecycle.sharedHosts.length === 0, 'REPLAY_EXCLUSIVE_HOST_REQUIRED', 409);
            claim = await claimReplayJudge(lifecycle, profile);
        } else {
            check(lifecycle.sharedHosts.includes(config.host), 'REPLAY_SHARED_HOST_REQUIRED', 409);
        }
        const judgeConfig = await freezeJudgeConfig(config, { signal: lifecycle.signal });
        contract = buildJudgeQualificationContract(judgeConfig);
        check(qualificationContractFingerprint(contract) === request.qualificationFingerprint, 'REPLAY_CONTRACT_CHANGED', 409);
        judgeConfig.cancelSignal = lifecycle.signal;
        if (calibrating) {
            lifecycle.assertActive();
            claim?.assertActive();
            started = true;
            const measure = () => require('./blindQualificationControls').runBlindControls(judgeConfig);
            controls = await (request.scorerVersion === CANDIDATE_SCORER_VERSION
                ? withCandidateRubric(measure) : measure());
        }
        for (const input of inputs) {
            lifecycle.assertActive();
            claim?.assertActive();
            started = true;
            let score, rejectionFields;
            try {
                score = await replayGrade({ ...input, judgeConfig, blindQualification, qualificationId: request.qualificationId });
            } catch (err) {
                // Only a settled, unusable verdict is local to one answer.
                // Transport, source and authority failures still stop the batch.
                if (err.code !== 'GRADE_REPLAY_SCORE' || err.statusCode !== 422
                    || err.retainAdmission || lifecycle.signal.aborted) throw err;
                rejectionFields = rejection(err.code, err.rejectionReason);
            }
            const { resultId, promptId, responseSha256 } = input.source;
            grades.push({ resultId, promptId, responseSha256, originalScore: input.row.quality_score,
                ...(input.purpose && { sourceFingerprint: sourceFingerprint(input) }),
                originalScorer: input.row.scorer_version, ...(rejectionFields || { score }) });
        }
        const fresh = await loadInputs(request);
        check(fresh.every((input, i) => input.row.quality_score === grades[i].originalScore
            && input.row.scorer_version === grades[i].originalScorer
            && (!input.purpose || sourceFingerprint(input) === grades[i].sourceFingerprint)), 'REPLAY_SOURCE_CHANGED', 409);
        await judgeFor(request, categories);
        if (needsBlind) check(await proofId() === blindQualification, 'REPLAY_BLIND_QUALIFICATION_CHANGED', 409);
        lifecycle.assertActive();
        claim?.assertActive();
    } catch (err) {
        failure = err;
    }
    if (admitting && !lifecycle && !failure?.admissionRefused) {
        await finish(request, { state: 'uncertain', runtimeReleased: false, errorCode: errorCode(failure) });
        return;
    }
    if (lifecycle) {
        try {
            if (failure?.retainAdmission || lifecycle.signal.aborted
                || /TERMINALITY_UNKNOWN|INFERENCE_(RECOVERY_REQUIRED|ADMISSION_LOST)/.test(failure?.code || '')) {
                throw failure || new Error('Lost authority');
            }
            if (claim) {
                restoration = await claim.release();
                check(restoration?.restored === true, 'REPLAY_JUDGE_RELEASE_UNCONFIRMED', 503);
            }
            release = await lifecycle.complete();
            check(release?.released, 'REPLAY_RELEASE_UNCONFIRMED', 503);
        } catch (err) {
            await claim?.drain();
            await lifecycle.retainForRecovery(err);
            await finish(request, { state: 'uncertain', runtimeReleased: false, errorCode: errorCode(err) });
            return;
        }
    }
    if (failure) {
        const code = errorCode(failure);
        logger.warn('Historical grade replay stopped', { requestId: request.requestId, code });
        await finish(request, { state: started ? 'failed' : 'refused', runtimeReleased: true,
            errorCode: code, ...(release && { release }), ...(restoration && { restoration }) });
        return;
    }
    const state = grades.some(g => g.rejected) ? 'partial' : 'completed';
    await finish(request, { state, runtimeReleased: true, release, qualificationContract: contract, grades,
        ...(restoration && { restoration }), ...(controls && { controls }) });
}

function duplicate(doc, request) {
    check(doc.intentHash === intentHash(request) && doc.dispatchId === request.dispatchId
        && doc.queueRequestId === request.queueRequestId, 'REPLAY_ID_CONFLICT', 409);
    return receipt(doc);
}

async function startReplay(request) {
    validateRequest(request);
    const existing = await Replay.findById(request.requestId).lean();
    if (existing) return duplicate(existing, request);
    const record = await getQualificationRecord(request.qualificationId);
    check(record?.judge_host && record.judge_model, 'REPLAY_UNKNOWN_JUDGE', 409);
    await verifyDispatch(request, record.judge_host);

    // Create the unique multikey reservation before any execution, even on
    // installations where automatic index creation is disabled.
    await Replay.createIndexes();
    const { requestId, ...values } = request;
    const doc = { ...values, _id: requestId, intentHash: intentHash(request),
        judgeModel: record.judge_model, judgeHost: record.judge_host, state: 'running',
        runtimeReleased: false, grades: [], reservations: request.sources.map(s => request.purpose === REASONING_PURPOSE
            ? [s.resultId, request.purpose].join('/')
            : [s.resultId, request.scorerVersion, request.qualificationFingerprint].join('/')) };
    if (request.purpose === CONTROL_PURPOSE) delete doc.reservations;
    try {
        await Replay.create(doc);
    } catch (err) {
        if (err.code !== 11000) throw err;
        const found = await Replay.findById(requestId).lean();
        if (found) return duplicate(found, request);
        const { reservations, ...refused } = doc;
        return receipt(await Replay.create({ ...refused, state: 'refused', runtimeReleased: true,
            errorCode: 'REPLAY_ALREADY_RESERVED', finishedAt: new Date() }));
    }
    execute(request).catch(err => logger.error('Grade replay requires reconciliation', { requestId, code: errorCode(err) }));
    return receipt(doc);
}

async function readReplay(id) {
    const doc = await Replay.findById(id).lean();
    check(doc, 'REPLAY_NOT_FOUND', 404);
    return receipt(doc);
}

async function reconcileReplay(request) {
    return receipt(await settleReplay(request));
}

module.exports = { startReplay, readReplay, reconcileReplay, loadInputs, execute, receipt };
