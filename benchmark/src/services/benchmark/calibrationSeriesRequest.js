'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { getHeavyWork } = require('../../clients/coreHeavyQueue');
const { checkJudgeLimits } = require('./judgeLaunchLimits');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { CANDIDATE_SCORER_VERSION } = require('../scoring/candidateRubric');

const seriesPattern = /^[a-z0-9-]{1,48}-[a-f0-9]{32}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const requestKeys = ['seriesId', 'requestId', 'queueRequestId', 'dispatchId', 'offset', 'count', 'judge'];
const judgeKeys = ['host', 'model', 'num_ctx', 'num_predict', 'timeout', 'temperature', 'seed', 'max_retries',
    'think', 'voting_count'];
const candidateKeys = [...judgeKeys, 'scorerVersion'];
const diagnosticKeys = [...candidateKeys, 'diagnosticSuite'];
const TRANSFER_SUITE = 'transfer-v1';

function exact(value, keys) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Keep the selector in the queued intent and the immutable series input.
// The execution contract describes the model, not the scoring protocol.
const proofKeys = ['contractFingerprint', 'referenceFingerprint', 'pinFingerprint', 'resourceFingerprint', 'scorerVersion'];

function seriesScorerVersion(judge) {
    if (judge && Object.hasOwn(judge, 'placement')) {
        const { placement, ...settings } = judge;
        const version = seriesScorerVersion(settings);
        return version && exact(placement, proofKeys) && placement.scorerVersion === version
            && proofKeys.slice(0, -1).every(key => typeof placement[key] === 'string'
                && /^[a-f0-9]{64}$/.test(placement[key])) ? version : null;
    }
    if (exact(judge, judgeKeys)) return SCORER_VERSION;
    if (exact(judge, candidateKeys) && judge.scorerVersion === CANDIDATE_SCORER_VERSION) return CANDIDATE_SCORER_VERSION;
    if (exact(judge, diagnosticKeys) && judge.scorerVersion === CANDIDATE_SCORER_VERSION
        && judge.diagnosticSuite === TRANSFER_SUITE) return CANDIDATE_SCORER_VERSION;
    return null;
}

function executionJudge({ scorerVersion, placement, diagnosticSuite, ...settings }) {
    return settings;
}

function validJudge(judge) {
    if (!seriesScorerVersion(judge)) return false;
    const { host, model, num_ctx, num_predict, timeout, temperature, seed, max_retries, think, voting_count } = judge;
    const url = typeof host === 'string' && URL.parse(host);
    // Bind the literal queue endpoint. Wildcards would resolve to a different judge host.
    return url && ['http:', 'https:'].includes(url.protocol) && url.origin === host
        && !['0.0.0.0', '[::]'].includes(url.hostname)
        && typeof model === 'string' && model.length > 0 && model.length <= 512 && !/[\s\p{Cc}]/u.test(model)
        && Number.isSafeInteger(num_ctx) && num_ctx >= 512
        && Number.isSafeInteger(num_predict) && Number.isSafeInteger(timeout)
        && Number.isFinite(temperature) && temperature >= 0 && Number.isSafeInteger(seed)
        && Number.isSafeInteger(max_retries) && max_retries >= 0
        && typeof think === 'boolean' && voting_count === 1 && !checkJudgeLimits(judge).error;
}

function validateRequest(body) {
    if (exact(body, requestKeys)
        && [body.seriesId, body.requestId].every(id => typeof id === 'string' && seriesPattern.test(id))
        && [body.queueRequestId, body.dispatchId].every(id => typeof id === 'string' && uuid.test(id))
        && Number.isSafeInteger(body.offset) && body.offset >= 0 && body.offset <= 999
        && Number.isSafeInteger(body.count) && body.count >= 1 && body.count <= 4
        && validJudge(body.judge)) return;
    const code = 'CALIBRATION_INVALID_REQUEST';
    throw Object.assign(new Error(code), { code, statusCode: 400 });
}

// The title commits to the whole slice before Core issues the queue and dispatch IDs.
function intentHash({ seriesId, requestId, offset, count, judge }) {
    return fingerprint({ seriesId, requestId, offset, count, judge });
}

async function verifyDispatch(body) {
    validateRequest(body);
    const job = await getHeavyWork(body.queueRequestId);
    const now = Date.now();
    if (job?.key === body.requestId && job.id === body.queueRequestId && job.dispatchId === body.dispatchId
        && job.kind === 'diagnostic' && job.executor?.mode === 'operator'
        && ['running', 'dispatching'].includes(job.state)
        && Array.isArray(job.hosts) && job.hosts.length === 1 && job.hosts[0] === body.judge.host
        && (!body.judge.placement || (Array.isArray(job.resourceIds)
            && fingerprint(job.resourceIds) === body.judge.placement.resourceFingerprint))
        && Date.parse(job.notBefore) <= now && Date.parse(job.startBefore) > now
        && Date.parse(job.reservation?.start) <= now && Date.parse(job.reservation?.end) > now
        && typeof job.title === 'string' && job.title.startsWith('Calibration ' + intentHash(body))) return;
    const code = 'CALIBRATION_DISPATCH_MISMATCH';
    throw Object.assign(new Error(code), { code, statusCode: 409 });
}

module.exports = { validJudge, validateRequest, verifyDispatch, intentHash, seriesPattern, seriesScorerVersion, executionJudge,
    TRANSFER_SUITE };
