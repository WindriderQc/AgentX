'use strict';

const { createHash } = require('node:crypto');
const { getHeavyWork } = require('../../clients/coreHeavyQueue');
const { listQualifications, getQualificationRecord, assessJudgeCategories, candidateControlJudge } = require('./judgeQualification');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { assessJudgeModels, modelFamily } = require('./judgeIndependence');
const { CANDIDATE_SCORER_VERSION } = require('../scoring/candidateRubric');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { CONTROL_PURPOSE } = require('./blindQualification');
const { REASONING_PURPOSE } = require('./numericReasoningReplay');

function check(value, code = 'REPLAY_INVALID_REQUEST', statusCode = 400) {
    if (!value) throw Object.assign(new Error(code), { code, statusCode });
}

const objectId = /^[0-9a-f]{24}$/;
const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const requestIdPattern = /^[a-z0-9-]{1,48}-[a-f0-9]{32}$/;
const matches = (pattern, v) => typeof v === 'string' && pattern.test(v);
const exact = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj)
    && Object.keys(obj).sort().join(' ') === names.split(' ').sort().join(' ');

function validateRequest(body) {
    let keys = 'requestId queueRequestId dispatchId scorerVersion qualificationId qualificationFingerprint sources';
    if (body && Object.hasOwn(body, 'temporaryJudge')) {
        const profile = body.temporaryJudge;
        check(exact(profile, 'seriesId profileFingerprint') && matches(requestIdPattern, profile.seriesId)
            && matches(hash, profile.profileFingerprint));
        keys += ' temporaryJudge';
    }
    const controls = body?.purpose === CONTROL_PURPOSE;
    check(controls || body?.purpose === REASONING_PURPOSE ? exact(body, keys + ' purpose') : exact(body, keys));
    check(matches(requestIdPattern, body.requestId) && matches(uuid, body.queueRequestId) && matches(uuid, body.dispatchId));
    check(matches(objectId, body.qualificationId) && matches(hash, body.qualificationFingerprint)
        && typeof body.scorerVersion === 'string' && (/^\d+\.\d+\.\d+$/.test(body.scorerVersion)
            || (body.scorerVersion === CANDIDATE_SCORER_VERSION && controls && body.temporaryJudge)));
    validateSources(body.sources, controls);
}

function validateSources(sources, controls = false) {
    check(Array.isArray(sources) && (controls ? sources.length === 0 : sources.length >= 1 && sources.length <= 4));
    for (const row of sources) {
        check(exact(row, 'resultId batchId promptId promptFingerprint cohort model host think responseSha256'));
        check([row.resultId, row.batchId, row.promptId].every(v => matches(objectId, v))
            && [row.promptFingerprint, row.cohort, row.responseSha256].every(v => matches(hash, v))
            && [row.model, row.host].every(v => typeof v === 'string' && v.length > 0 && v.length <= 512)
            && typeof row.think === 'boolean');
    }
    check(new Set(sources.map(r => r.resultId)).size === sources.length);
}

// The queue title binds the owner-approved selection even before the native
// worker knows the Core dispatch ID. Input keys are a closed ASCII vocabulary.
function intentHash({ scorerVersion, qualificationId, qualificationFingerprint, sources, purpose, temporaryJudge }) {
    const json = JSON.stringify({ scorerVersion, qualificationId, qualificationFingerprint, sources, purpose, temporaryJudge },
        (_, v) => v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    return createHash('sha256').update(json).digest('hex');
}

// Bind the restoration to the same queued intent on subsequent leaderboard reads.
function verifiedRestoration(job) {
    return !Object.hasOwn(job, 'temporaryJudge') || (job.temporaryJudge && job.intentHash === intentHash(job)
        && job.runtimeReleased === true && job.release?.released === true && job.restoration?.restored === true
        && matches(hash, job.restoration.snapshotIdentity));
}

async function verifyDispatch(request, host) {
    const job = await getHeavyWork(request.queueRequestId);
    const now = Date.now();
    check(job?.key === request.requestId && job.id === request.queueRequestId && job.dispatchId === request.dispatchId
        && job.kind === 'diagnostic' && job.executor?.mode === 'operator'
        && ['running', 'dispatching'].includes(job.state)
        && job.hosts?.length === 1 && job.hosts[0] === host
        && Date.parse(job.notBefore) <= now && Date.parse(job.startBefore) > now
        && Date.parse(job.reservation?.start) <= now && Date.parse(job.reservation?.end) > now
        && job.title?.startsWith('Replay ' + intentHash(request)), 'REPLAY_DISPATCH_MISMATCH', 409);
}

async function judgeFor(request, categories = []) {
    if (request.scorerVersion === CANDIDATE_SCORER_VERSION) {
        validateRequest(request);
        check(request.purpose === CONTROL_PURPOSE && request.temporaryJudge && request.sources.length === 0
            && categories.length === 1 && categories[0] === 'math', 'REPLAY_NOT_QUALIFIED', 409);
        const config = await candidateControlJudge(request.qualificationId, request.qualificationFingerprint);
        check(config && modelFamily(config.model), 'REPLAY_NOT_QUALIFIED', 409);
        return config;
    }
    const registry = await listQualifications({ limit: 200 });
    // The registry shows the last attempt. An interrupted calibration does
    // not supersede the decisive record. Dispatch still requires that exact
    // record, even when another successful calibration uses the same model.
    const latest = registry.records.find(v => v.current?.decisive_record_id === request.qualificationId
        && v.qualification_contract_fingerprint === request.qualificationFingerprint);
    check(latest?.current.status === 'qualified' && latest.scorer_version === SCORER_VERSION, 'REPLAY_NOT_QUALIFIED', 409);
    let r = latest;
    if (latest.id !== request.qualificationId) {
        check(latest.failed?.includes('incomplete'), 'REPLAY_NOT_QUALIFIED', 409);
        r = await getQualificationRecord(request.qualificationId);
        check(r && r.judge_host === latest.judge_host && r.judge_model === latest.judge_model, 'REPLAY_NOT_QUALIFIED', 409);
    }
    check(request.scorerVersion === SCORER_VERSION && r?.scorer_version === SCORER_VERSION
        && r.reference_fingerprint === registry.reference_fingerprint && r.reference_source === 'authored_calibration_set'
        && r.id === request.qualificationId && r.qualified && Array.isArray(r.failed) && !r.failed.length
        && r.qualification_contract_fingerprint === request.qualificationFingerprint
        && !r.judge_config.multi_judge?.enabled && !r.judge_config.target?.executionKind
        && qualificationContractFingerprint(buildJudgeQualificationContract(r.judge_config)) === request.qualificationFingerprint,
    'REPLAY_NOT_QUALIFIED', 409);
    const { model, host } = r.judge_config;
    check(modelFamily(model) && (request.purpose === CONTROL_PURPOSE && request.sources.length === 0
        || request.sources.length > 0 && request.sources.every(s => modelFamily(s.model))
        && assessJudgeModels(request.sources.map(s => s.model), [model], request.sources.length).authoritative),
    'REPLAY_NOT_INDEPENDENT', 409);
    if (categories.length) {
        const result = await assessJudgeCategories({ host, model, qualification_contract: r.qualification_contract }, categories);
        check(categories.every(c => result[c]?.status === 'validated' && result[c].record_id === r.id),
            'REPLAY_CATEGORY_NOT_VALIDATED', 409);
    }
    return r.judge_config;
}

module.exports = { validateSources, check, validateRequest, requestIdPattern, intentHash, verifiedRestoration, verifyDispatch, judgeFor };
