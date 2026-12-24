'use strict';

// No leases, queue mutations, model loads or series writes here. The operator
// stores the selected manifest and submits each *individual* intent to Core.
const { isIPv4 } = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const { fingerprint } = require('../../../../shared/workerContract');
const { machineOf, availability } = require('../../../../shared/heavyWorkPlacement');
const Series = require('../../../models/JudgeCalibrationSeries');
const { getHeavyWork } = require('../../clients/coreHeavyQueue');
const { suiteFor } = require('./calibrationDiagnosticSuite');
const { validJudge, seriesScorerVersion, seriesPattern, intentHash } = require('./calibrationSeriesRequest');
const { discardedAttempt } = require('./calibrationSettlement');
const { placementInventory } = require('./calibrationPlacementInventory');

const SCHEMA = 'agentx.judge-calibration-placement/v1';
const PAUSE_MS = 125_000;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const keys = (value, names) => !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function requirePlan(ok, code = 'CALIBRATION_INVALID_PLAN', statusCode = 400) {
    if (!ok) throw Object.assign(new Error(code), { code, statusCode });
}

function validateInput(input) {
    requirePlan(keys(input, ['campaignId', 'judges', 'hostIds', 'estimatedMinutes']));
    const { campaignId, judges, hostIds, estimatedMinutes } = input;
    requirePlan(typeof campaignId === 'string' && seriesPattern.test(campaignId)
        && Array.isArray(hostIds) && hostIds.length >= 1 && hostIds.length <= 8
        && hostIds.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id))
        && new Set(hostIds).size === hostIds.length
        && Number.isSafeInteger(estimatedMinutes) && estimatedMinutes >= 1 && estimatedMinutes <= 30);
    requirePlan(Array.isArray(judges) && judges.length === 2
        && judges.every(j => keys(j, ['settings', 'digest']) && hash(j.digest)
            && j.settings && !Object.hasOwn(j.settings, 'host') && !Object.hasOwn(j.settings, 'placement')
            && validJudge({ ...j.settings, host: 'http://placeholder.invalid' }))
        && judges[0].digest !== judges[1].digest
        && judges[0].settings.diagnosticSuite === judges[1].settings.diagnosticSuite
        && judges[0].settings.scorerVersion === judges[1].settings.scorerVersion);
}

// Same host under different ports is one machine. Without independent
// addresses or when Core reports a physical alias, alternate conservatively.
function independent(a, b) {
    const left = machineOf(a.host), right = machineOf(b.host);
    const concrete = ip => isIPv4(ip) && !ip.startsWith('127.') && !ip.startsWith('0.');
    return concrete(left) && concrete(right) && left !== right && a.hostId !== b.hostId
        && !a.resourceIds.some(id => b.resourceIds.includes(id));
}

function blocked(host, jobs, minutes, now) {
    const { blockedBy, taken } = availability({ hosts: [host.host], resourceIds: host.resourceIds }, jobs);
    if (blockedBy.length) return 'queue_busy';
    if (taken.some(t => t.start < now + minutes * 60_000 && t.end > now)) return 'queue_reserved';
    return null;
}

// The same campaign and lane retain their keys across previews. A different
// host or budget cannot create a replacement request for a lost submission.
const seriesKey = (id, lane) => 'judge-pair-' + fingerprint([id, lane]).slice(0, 32);
const requestKey = (id, lane, offset, attempt = 0) =>
    id.slice(0, -32) + fingerprint([id, lane, offset, attempt]).slice(0, 32);
const seriesFor = input => input.judges.map((_, i) => seriesKey(input.campaignId, i));

function assignment(host, lane) {
    const { hostId, resourceIds } = host;
    const { contractFingerprint, pin } = host.targets[lane];
    return { hostId, host: host.host, resourceIds, contractFingerprint, pinFingerprint: fingerprint(pin) };
}

function makeJudge(manifest, i) {
    const { input, referenceFingerprint, scorerVersion, assignments } = manifest;
    const { host, contractFingerprint, pinFingerprint } = assignments[i];
    return { ...input.judges[i].settings, host,
        placement: { contractFingerprint, referenceFingerprint, scorerVersion, pinFingerprint,
            resourceFingerprint: fingerprint(assignments[i].resourceIds) } };
}

// Only an operator-supplied Core cancellation can reopen a missed start.
// Keep these IDs with the saved plan, including after Core archives the job.
async function expiredWindows(ids) {
    requirePlan(Array.isArray(ids) && ids.length <= 8 && new Set(ids).size === ids.length
        && ids.every(id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)));
    const jobs = await Promise.all(ids.map(id => getHeavyWork(id)));
    requirePlan(jobs.every((j, i) => j?.id === ids[i] && j.state === 'cancelled'
        && j.cancellationReason?.code === 'window_expired_before_start'
        && Date.parse(j.cancellationReason.at) <= Date.parse(j.finishedAt) && Date.parse(j.finishedAt) <= Date.now()
        && !j.dispatchId && !j.dispatchedAt && !j.operation && !j.releaseReceipt
        && j.kind === 'diagnostic' && j.executor?.mode === 'operator'),
        'CALIBRATION_WINDOW_UNCONFIRMED', 409);
    return jobs;
}

function nextIntent(manifest, lane, offset, attempt, expired) {
    const { input, total } = manifest;
    const judge = makeJudge(manifest, lane);
    const body = { judge, offset, seriesId: seriesKey(input.campaignId, lane),
        requestId: requestKey(input.campaignId, lane, offset, attempt),
        count: offset && !attempt ? Math.min(2, total - offset) : 1 };
    for (let n = 0; n < expired.length; n++) {
        const job = expired.find(j => j.key === body.requestId);
        if (!job) break;
        requirePlan(isDeepStrictEqual(job.hosts, [judge.host]) && job.title?.startsWith('Calibration ' + intentHash(body)),
            'CALIBRATION_PLAN_MISMATCH', 409);
        body.requestId = body.requestId.slice(0, -32) + fingerprint([body.requestId, job.id]).slice(0, 32);
    }
    return { body, queue: { key: body.requestId, hosts: [judge.host], kind: 'diagnostic',
        estimatedMinutes: input.estimatedMinutes, title: 'Calibration ' + intentHash(body) } };
}

async function documents(input) {
    const ids = seriesFor(input);
    const docs = await Series.find({ _id: { $in: ids } }, { results: 0, judgeConfig: 0 }).lean();
    return ids.map(id => docs.find(doc => doc._id === id));
}

function validateManifest(plan) {
    requirePlan(keys(plan, ['manifest', 'planFingerprint']) && hash(plan.planFingerprint));
    const { manifest, planFingerprint } = plan;
    requirePlan(keys(manifest, ['schema', 'input', 'assignments', 'total', 'scorerVersion', 'referenceFingerprint'])
        && manifest.schema === SCHEMA && fingerprint(manifest) === planFingerprint);
    const { input, assignments } = manifest;
    validateInput(input);
    requirePlan(Array.isArray(assignments) && assignments.length === 2 && assignments.every((a, i) =>
        keys(a, ['hostId', 'host', 'resourceIds', 'contractFingerprint', 'pinFingerprint'])
        && input.hostIds.includes(a.hostId) && Array.isArray(a.resourceIds) && a.resourceIds.every(id => typeof id === 'string')
        && validJudge(makeJudge(manifest, i))));
    const suite = suiteFor(input.judges[0].settings);
    requirePlan(manifest.total === suite.cases.length && manifest.referenceFingerprint === suite.referenceFingerprint,
        'CALIBRATION_SUITE_CHANGED', 409);
}

async function planPlacement(input) {
    validateInput(input);
    const { judges, hostIds, estimatedMinutes, campaignId } = input;
    const { hosts, jobs, observedAt } = await placementInventory(judges, hostIds);
    const docs = await documents(input);
    requirePlan(!docs.some(Boolean) && judges.every((_, i) => !jobs.some(job =>
        job.key === requestKey(campaignId, i, 0))), 'CALIBRATION_PLAN_IN_USE', 409);
    const now = Date.now();
    const diagnostics = hosts.map(h => ({
        hostId: h.hostId, reasons: h.targets.map(target => target.reason || blocked(h, jobs, estimatedMinutes, now))
    }));
    // Consider every pair before committing the more flexible judge to a
    // machine. A greedy first choice can leave the other judge nowhere to run.
    const options = judges.map((_, i) => hosts.filter((h, j) => !diagnostics[j].reasons[i])
        .sort((a, b) => hostIds.indexOf(a.hostId) - hostIds.indexOf(b.hostId)));
    const pairs = options[0].flatMap(a => options[1].map(b => [a, b]));
    const chosen = pairs.find(pair => independent(...pair)) || pairs[0];
    const base = { observedAt, diagnostics, authorization: 'planning_only' };
    if (!chosen) return { ...base, mode: 'blocked', plan: null };
    const assignments = chosen.map(assignment);
    const suite = suiteFor(judges[0].settings);
    const manifest = { schema: SCHEMA, input, assignments, total: suite.cases.length,
        scorerVersion: seriesScorerVersion(chosen[0].targets[0].judge), referenceFingerprint: suite.referenceFingerprint };
    const plan = { manifest, planFingerprint: fingerprint(manifest) };
    validateManifest(plan);
    return { ...base, mode: independent(...chosen) ? 'parallel' : 'alternating', plan };
}

// Core may have archived this dispatch. Its exact terminal proof remains
// available by id even when it is absent from the current placement view.
async function releasedAt(doc, step) {
    const job = await getHeavyWork(step.queueRequestId);
    const proof = job?.releaseReceipt;
    const outcome = step.state === 'completed' ? 'completed' : 'failed';
    if (job?.id !== step.queueRequestId || job.key !== step.requestId || job.state !== outcome
        || job.dispatchId !== step.dispatchId || job.kind !== 'diagnostic' || job.executor?.mode !== 'operator'
        || !isDeepStrictEqual(job.hosts, [doc.judge.host]) || !job.title?.startsWith('Calibration ' + step.intentHash)
        || !proof?.receiptRef || proof.receiptRef !== job.executor.receiptRef || proof.operationId !== step.dispatchId
        || (step.settlement && step.settlement.receiptSha256 !== proof.receiptSha256)
        || !hash(proof.receiptSha256) || proof.authority !== 'operator-attestation' || proof.state !== outcome
        || proof.confirmation !== 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED') return null;
    return Date.parse(job.finishedAt) || null;
}

async function progress(manifest, lane, doc, jobs, expired) {
    const seriesId = seriesKey(manifest.input.campaignId, lane);
    const offset = doc?.offset ?? 0;
    const state = { seriesId, offset, state: 'eligible', attempt: 0 };
    if (doc) {
        requirePlan(doc.total === manifest.total && doc.referenceFingerprint === manifest.referenceFingerprint
            && doc.scorerVersion === manifest.scorerVersion && isDeepStrictEqual(doc.judge, makeJudge(manifest, lane))
            && (!offset || doc.contractFingerprint === manifest.assignments[lane].contractFingerprint),
        'CALIBRATION_PLAN_MISMATCH', 409);
        const step = doc.steps.at(-1);
        const completed = ['ready', 'completed'].includes(doc.state) && step?.state === 'completed'
            && step.release?.released === true && step.offset + step.count === offset;
        const retry = step && step.offset === offset && (doc.state === 'refused' && step.state === 'refused'
            || (doc.state === 'failed' && offset > 0 && discardedAttempt(step)));
        if ((!completed && !retry) || step.runtimeReleased !== true) {
            return { ...state, state: 'observe', nativeState: doc.state, requestId: step?.requestId };
        }
        const priorAttempts = doc.steps.filter(s => s.offset === step.offset).length - 1;
        const prior = nextIntent(manifest, lane, step.offset, priorAttempts, expired).body;
        requirePlan(step.intentHash === intentHash(prior) && step.requestId === prior.requestId
            && step.count === prior.count, 'CALIBRATION_PLAN_MISMATCH', 409);
        const when = await releasedAt(doc, step);
        if (!when) return { ...state, state: 'await_release', requestId: step.requestId };
        state.resumeAt = new Date(when + PAUSE_MS).toISOString();
        if (offset === manifest.total && doc.state === 'completed') return { ...state, state: 'completed' };
        requirePlan(offset < manifest.total && (doc.state === 'ready' || retry), 'CALIBRATION_PLAN_MISMATCH', 409);
        if (retry) {
            if (priorAttempts >= 2 || doc.steps.length >= doc.total + 16) return { ...state, state: 'review' };
            state.attempt = priorAttempts + 1;
        }
    }
    const { requestId } = nextIntent(manifest, lane, offset, state.attempt, expired).body;
    const queued = jobs.find(j => j.key === requestId);
    if (queued) {
        const review = ['cancelled', 'completed', 'failed'].includes(queued.state)
            || queued.presentation?.nextAction?.code === 'review_window';
        return { ...state, state: review ? 'review' : 'observe', requestId, queueRequestId: queued.id,
            queueState: queued.state };
    }
    return state;
}

async function nextSlices(request) {
    const { expiredQueueIds = [], ...plan } = request || {};
    validateManifest(plan);
    const expired = await expiredWindows(expiredQueueIds);
    const { manifest } = plan;
    const { input, assignments } = manifest;
    const { hosts, jobs, observedAt } = await placementInventory(input.judges, [...new Set(assignments.map(a => a.hostId))]);
    const docs = await documents(input);
    const lanes = await Promise.all(docs.map((doc, i) => progress(manifest, i, doc, jobs, expired)));
    const parallel = independent(...assignments);
    const mode = parallel ? 'parallel' : 'alternating';
    const now = Date.now();
    const pending = lanes.filter(l => l.state !== 'completed');
    const turn = pending.some(l => l.state !== 'eligible') ? null : pending.sort((a, b) => a.offset - b.offset)[0];
    const intents = [];
    for (const [i, lane] of lanes.entries()) {
        if (lane.state !== 'eligible') continue;
        if (!parallel && turn !== lane) { lane.state = 'wait_turn'; continue; }
        const waitUntil = Math.max(...(parallel ? [lane] : lanes).map(l => Date.parse(l.resumeAt) || 0));
        if (waitUntil > now) { lane.state = 'pause'; lane.resumeAt = new Date(waitUntil).toISOString(); continue; }
        const host = hosts.find(h => h.hostId === assignments[i].hostId);
        const reason = host?.targets[i]?.reason;
        if (!host || reason || !isDeepStrictEqual(assignment(host, i), assignments[i])) {
            lane.state = reason || 'placement_changed';
            continue;
        }
        lane.state = blocked(host, jobs, input.estimatedMinutes, now) || 'proposed';
        if (lane.state === 'proposed') intents.push(nextIntent(manifest, i, lane.offset, lane.attempt, expired));
    }
    return { observedAt, mode, lanes, intents, authorization: 'planning_only' };
}

module.exports = { planPlacement, nextSlices };
