'use strict';

const Series = require('../../../models/JudgeCalibrationSeries');
const { fingerprint } = require('../../../../shared/workerContract');
const { canonicalSha256Digest, exactModelNamesMatch } = require('../../../../shared/artifactIdentity');
const { isOllamaPermanentExpiry } = require('../../../../shared/ollamaResidency');
const { getHostResidency } = require('../../helpers/ollamaHostConfig');
const { getDedicationStatuses } = require('../../clients/coreApiClient');
const { listRunning } = require('../../clients/ollamaClient');
const { discardedAttempt } = require('./calibrationSettlement');
const { validateProgress } = require('./calibrationSeries');
const { seriesPattern, intentHash, executionJudge } = require('./calibrationSeriesRequest');
const { loadReferenceSet } = require('./judgeQualification');
const { resolveReadyJudgeTarget } = require('./judgeReadiness');
const { freezeJudgeConfig } = require('./judgeExecutionContract');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');

function conflict(reason) {
    const code = 'REPLAY_JUDGE_PROFILE_' + reason;
    return Object.assign(new Error(code), { code, statusCode: 409 });
}

// A running step has not consumed its references yet. Only the released
// prefix can attest to the execution contract, exactly as on native resume.
function validateSeries(doc, seriesId) {
    if (doc?._id !== seriesId || !Number.isSafeInteger(doc.offset) || doc.offset < 1
        || !Array.isArray(doc.steps) || !doc.steps.length) throw conflict('SERIES');
    const { state, offset, total, steps, judge } = doc;
    const last = steps.at(-1);
    const settled = state === 'failed' && last?.settlement && discardedAttempt(last);
    if (['completed', 'publishing'].includes(state)) {
        if (offset !== total || !/^[a-f0-9]{24}$/.test(String(doc.publicationId))) throw conflict('PUBLICATION');
    } else if ((!settled && !['ready', 'refused', 'running'].includes(state)) || offset >= total || doc.publicationId != null) {
        throw conflict('SERIES');
    }
    if (state === 'running') {
        const pending = steps.at(-1);
        if (pending?.state !== 'running' || pending.runtimeReleased !== false || pending.offset !== offset
            || !Number.isSafeInteger(pending.count) || pending.count < 1 || pending.count > 4 || offset + pending.count > total
            || pending.intentHash !== intentHash({ ...pending, seriesId, judge })) throw conflict('SERIES');
    }
    try {
        validateProgress({ ...doc, steps: state === 'running' ? steps.slice(0, -1) : steps }, loadReferenceSet());
    } catch {
        throw conflict('SERIES');
    }
}

function permanentPin(statuses, host, model) {
    const matches = statuses.filter(status => (status.hostUrl || status.host) === host);
    const [pref] = matches;
    if (matches.length !== 1 || pref.hostKeyDrift || pref.maxConcurrentModels !== 2
        || !Array.isArray(pref.pinnedModels) || pref.pinnedModels.length !== 1) throw conflict('HOST');
    const { live, benchmarkClaim, sessionHold, pinnedModels: [pin] } = pref;
    if (benchmarkClaim?.batchId || benchmarkClaim?.finalizing || sessionHold?.holdId
        || ['benchmarking', 'restoring', 'swapping', 'offline'].includes(pref.status)) throw conflict('BUSY');
    if (live?.online !== true || live.allPinnedLoaded !== true || live.observation?.status !== 'fresh'
        || live.gpuHealth?.status !== 'healthy' || live.gpuHealth.residency !== 'cpu') throw conflict('HOST');
    if (!pin?.model || exactModelNamesMatch(pin.model, model) || pin.keepAlive !== -1 || pin.autoRestore !== true
        || !Number.isSafeInteger(pin.contextSize) || pin.contextSize < 1) throw conflict('PIN');
    return pin;
}

function checkResident(row, model, contextSize) {
    if (!row || !exactModelNamesMatch(row.name || row.model, model)
        || (row.model && !exactModelNamesMatch(row.model, model))
        || row.context_length !== contextSize || row.size_vram !== 0) throw conflict('RESIDENCY');
    try {
        return canonicalSha256Digest(row.digest);
    } catch {
        throw conflict('RESIDENCY');
    }
}

async function readResidency(host, model, contextSize, judgeDigest) {
    const configured = permanentPin(await getDedicationStatuses(), host, model);
    const { models } = await listRunning(host);
    return verifyResidentSlot(configured, models, model, contextSize, judgeDigest);
}

function verifyResidentSlot(configured, models, model, contextSize, judgeDigest) {
    if (!Array.isArray(models) || ![1, 2].includes(models.length)) throw conflict('RESIDENCY');
    const primary = models.find(row => exactModelNamesMatch(row?.name || row?.model, configured.model));
    const digest = checkResident(primary, configured.model, configured.contextSize);
    if (!isOllamaPermanentExpiry(primary.expires_at) || digest === judgeDigest) throw conflict('PIN');
    const slotFree = models.length === 1;
    if (!slotFree && checkResident(models.find(row => row !== primary), model, contextSize) !== judgeDigest) {
        throw conflict('RESIDENCY');
    }
    return { pin: { model: configured.model, digest, contextSize: configured.contextSize }, slotFree };
}

// Read-only identity and placement evidence. Neither a profile nor a published
// qualification ID authorizes a replay. Callers still check the verdict and
// acquire native admission before dispatching work.
async function replayJudgeProfile(seriesId) {
    if (typeof seriesId !== 'string' || !seriesPattern.test(seriesId)) throw conflict('SERIES');
    try {
        const doc = await Series.findById(seriesId).lean();
        validateSeries(doc, seriesId);
        const { contractFingerprint, offset, total, state } = doc;
        const judge = executionJudge(doc.judge);
        const { host, model, num_ctx: contextSize } = judge;
        if (getHostResidency(host) !== 'cpu') throw conflict('HOST');
        const ready = await resolveReadyJudgeTarget({ host, model });
        if (ready?.ready !== true || ready.target?.host !== host || ready.target.model !== model) throw conflict('TARGET');
        const frozen = await freezeJudgeConfig(judge);
        const contract = buildJudgeQualificationContract(frozen);
        if (!contract || qualificationContractFingerprint(contract) !== contractFingerprint
            || !Object.entries(judge).every(([key, value]) => doc.judgeConfig[key] === value && frozen[key] === value)) {
            throw conflict('CONTRACT');
        }
        const { pin, slotFree } = await readResidency(host, model, contextSize, canonicalSha256Digest(contract.artifact.digest));
        const identity = { seriesId, host, pin, contractFingerprint, contextSize, model };
        return { ...identity, profileFingerprint: fingerprint(identity), slotFree,
            qualificationId: state === 'completed' ? String(doc.publicationId) : null, offset, total, state };
    } catch (err) {
        if (err?.statusCode === 409 && err.code?.startsWith('REPLAY_JUDGE_PROFILE_')) throw err;
        throw conflict('UNAVAILABLE');
    }
}

module.exports = { replayJudgeProfile, permanentPin, verifyResidentSlot };
