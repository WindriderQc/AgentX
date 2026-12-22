'use strict';

const { canonicalSha256Digest, DEFAULT_RUNTIME_ARTIFACT_FRESHNESS_MS, exactModelNamesMatch } =
    require('../../../../shared/artifactIdentity');
const { fingerprint } = require('../../../../shared/workerContract');
const { normalizeModelTag } = require('../../../../shared/modelNames');
const { validDraftNumPredict } = require('../../../../shared/ollamaDraftOptions');
const { isOllamaPermanentExpiry } = require('../../../../shared/ollamaResidency');
const { hostUrlKey } = require('../../../../shared/ollamaHostConfig');
const { protectedBenchmarkHosts } = require('../../../../shared/benchmarkProtectedHosts');
const { BUSY_STATES } = require('../../../../shared/heavyWorkPlacement');
const { getConfiguredHosts } = require('../../helpers/ollamaHostConfig');
const { getDedicationStatuses } = require('../../clients/coreApiClient');
const { getRuntimeActive } = require('../../clients/coreCoverageReads');
const { listHeavyWork } = require('../../clients/coreHeavyQueue');
const { listModels, listRunning } = require('../../clients/ollamaClient');
const { executionJudge, validJudge } = require('./calibrationSeriesRequest');
const { freezeJudgeConfig } = require('./judgeExecutionContract');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { permanentPin, verifyResidentSlot } = require('./replayJudgeProfile');

function failure(code, statusCode) {
    return Object.assign(new Error(code), { code, statusCode });
}

function fresh(stamp) {
    if (typeof stamp !== 'string') return false;
    const age = Date.now() - Date.parse(stamp);
    return age >= 0 && age <= DEFAULT_RUNTIME_ARTIFACT_FRESHNESS_MS;
}

function configuredOrigin(configured, lane) {
    const url = URL.parse(lane?.url);
    return ['cpu', 'gpu'].includes(lane?.residency) && url && ['http:', 'https:'].includes(url.protocol)
        && url.origin === lane.url && hostUrlKey(lane.url) === lane.url && !['0.0.0.0', '[::]'].includes(url.hostname)
        && configured.filter(h => h.id === lane.id || hostUrlKey(h.url) === hostUrlKey(lane.url)).length === 1;
}

// Explicit IDs select configured endpoints. A caller cannot introduce a new destination.
function selectedHosts(hostIds) {
    const configured = getConfiguredHosts();
    if (!Array.isArray(hostIds) || hostIds.length < 1 || hostIds.length > 8
        || new Set(hostIds).size !== hostIds.length) throw failure('CALIBRATION_INVALID_HOSTS', 400);
    return hostIds.map(id => {
        const lane = configured.find(h => h.id === id);
        if (!configuredOrigin(configured, lane)) throw failure('CALIBRATION_INVALID_HOSTS', 400);
        return lane;
    });
}

function validResources(ids) {
    return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0);
}

function validJob(job) {
    if (!BUSY_STATES.includes(job?.state)) return ['requested', 'completed', 'failed', 'cancelled'].includes(job?.state);
    return validResources(job.resourceIds) && Array.isArray(job.hosts) && job.hosts.length > 0
        && job.hosts.every(h => URL.parse(h)?.hostname);
}

function checkSources(queue, endpoints, runtime, statuses) {
    if (queue?.authority !== 'core.heavy-work-queue' || queue.available !== true || queue.migrationRequired
        || !Array.isArray(queue.jobs) || queue.count !== queue.jobs.length
        || ((queue.jobs.length || queue.observedAt !== undefined) && !fresh(queue.observedAt))
        || endpoints.some(host => !validResources(queue.placementResources?.[host]))
        || !queue.jobs.every(validJob)
        || !Array.isArray(statuses) || runtime?.physicalResources?.configurationValid !== true
        || runtime.physicalResources.mappingChangeBlocked !== false
        || !['hostControls', 'workloads', 'inferences', 'coreWriters'].every(key => Array.isArray(runtime[key]))
        || !Object.hasOwn(runtime, 'maintenance') || !Object.hasOwn(runtime, 'drain')) {
        throw failure('CALIBRATION_INVENTORY_UNAVAILABLE', 503);
    }
}

function occupied(runtime, host, resources) {
    if (runtime.maintenance !== null || runtime.drain !== null || runtime.coreWriters.length) return true;
    const machine = new URL(host).hostname;
    function overlaps(item, hosts) {
        return !validResources(item?.resourceIds) || item.resourceIds.some(id => resources.includes(id))
            || !Array.isArray(hosts) || !hosts.length || hosts.some(h => {
                const name = URL.parse(h)?.hostname;
                return !name || name === machine;
            });
    }
    return runtime.hostControls.some(c => c?.active !== false && (c?.active !== true
        || !Array.isArray(c.hostnames) || !c.hostnames.length || c.hostnames.includes(machine) || overlaps(c, c.hosts)))
        || runtime.workloads.some(w => overlaps(w, w?.hosts))
        || runtime.inferences.some(i => overlaps(i, [i?.host]));
}

// An unpinned endpoint is eligible only for calibration, never as a replay profile.
// Compare both Core's fresh observation and the service's current resident list.
function preference(lane, statuses) {
    const matches = statuses.filter(row => row.hostUrl === lane.url);
    const [pref] = matches;
    const live = pref?.live;
    if (matches.length !== 1 || pref.hostKey !== lane.id || pref.hostKeyDrift
        || !['ready', 'idle'].includes(pref.status) || pref.benchmarkClaim?.batchId
        || pref.benchmarkClaim?.finalizing || pref.sessionHold?.holdId || !Array.isArray(pref.pinnedModels)
        || live?.online !== true || live.observation?.status !== 'fresh' || !fresh(live.observation.observedAt)
        || live.gpuHealth?.residency !== lane.residency || !Array.isArray(live.runningModels)) return null;
    if (!pref.pinnedModels.length) {
        return lane.residency === 'cpu' && lane.maxInflight === 1 && pref.maxConcurrentModels === 1 && live.status === 'idle'
            && live.gpuHealth.status === 'not_applicable' && live.runningModels.length === 0 ? pref : null;
    }
    const pins = pref.pinnedModels;
    const count = pins.length;
    if (!Number.isSafeInteger(pref.maxConcurrentModels) || count > pref.maxConcurrentModels
        || count > (lane.residency === 'gpu' ? 2 : 1)
        || live.allPinnedLoaded !== true || live.runningModels.length !== count
        || live.gpuHealth.status !== 'healthy' || live.status !== 'ready') return null;
    return pins.every(pin => {
        const matches = live.runningModels.filter(m => exactModelNamesMatch(pin?.model, m?.name));
        return matches.length === 1 && Number.isSafeInteger(matches[0].contextLength)
            && matches[0].contextLength > 0
            && (pin.contextSize === 0 || matches[0].contextLength === pin.contextSize);
    }) ? pref : null;
}

// Core resolves positive thread counts to whole threads. An explicit zero
// for drafting disables it, whereas an absent option keeps the model default.
function pinRunnerSettings(pin) {
    const numThread = Math.round(Number(pin.numThread));
    return {
        ...(Number.isFinite(numThread) && numThread > 0 && { numThread }),
        ...(validDraftNumPredict(pin.draftNumPredict) && { draftNumPredict: pin.draftNumPredict })
    };
}

// All residents have to match their permanent pins. A co-resident with an
// automatic context (e.g. an embedding model) keeps its observed context.
function pinnedSnapshot(pref, residents, pin) {
    const matches = residents.filter(row => exactModelNamesMatch(row.name || row.model, pin.model));
    const [row] = matches;
    const live = pref.live.runningModels.find(m => exactModelNamesMatch(m.name, pin.model));
    const fullyResident = pref.live.gpuHealth.residency === 'cpu' ? row?.size_vram === 0
        : Number.isSafeInteger(row?.size) && row.size > 0 && row.size_vram === row.size;
    if (matches.length !== 1 || !fullyResident || pin.keepAlive !== -1 || pin.autoRestore !== true
        || !isOllamaPermanentExpiry(row.expires_at) || row.context_length !== live.contextLength
        || (row.model && !exactModelNamesMatch(row.model, pin.model))) throw failure('CALIBRATION_PLACEMENT_PIN', 409);
    return { model: pin.model, digest: canonicalSha256Digest(row.digest), contextSize: row.context_length,
        ...pinRunnerSettings(pin) };
}

function judgeSlot(pref, residents, model, digest, contextSize) {
    if (!pref || !Array.isArray(residents) || residents.length !== pref.pinnedModels.length) {
        throw failure('CALIBRATION_PLACEMENT_PIN', 409);
    }
    if (!residents.length) return null;
    const pin = pref.pinnedModels.find(entry => exactModelNamesMatch(entry.model, model));
    const expected = canonicalSha256Digest(digest);
    if (pin) {
        const snapshot = pinnedSnapshot(pref, residents, pin);
        if (pin.contextSize !== contextSize || snapshot.digest !== expected || contextSize < 512) {
            throw failure('CALIBRATION_PLACEMENT_PIN', 409);
        }
        const sibling = pref.pinnedModels.find(p => p !== pin);
        if (sibling) {
            if (exactModelNamesMatch(sibling.model, model)) throw failure('CALIBRATION_PLACEMENT_PIN', 409);
            snapshot.sibling = { ...pinnedSnapshot(pref, residents, sibling), configuredContext: sibling.contextSize };
        }
        return snapshot;
    }
    const primary = permanentPin([pref], pref.hostUrl, model);
    const slot = verifyResidentSlot(primary, residents, model, contextSize, expected);
    return { ...slot.pin, ...pinRunnerSettings(primary) };
}

// Also used immediately before starting a planned slice. Do not mistake its own
// workload for a competitor or weaken the independent admission requirement.
async function checkPlacementPin(host, model, digest, contextSize, resourceFingerprint) {
    try {
        const configured = getConfiguredHosts();
        const lane = configured.find(h => h.url === host);
        if (!configuredOrigin(configured, lane) || protectedBenchmarkHosts().has(hostUrlKey(host))) throw new Error();
        const protectedUrls = [...protectedBenchmarkHosts()].map(url => new URL(url).origin);
        const queue = await listHeavyWork([host, ...protectedUrls]);
        const resources = queue?.placementResources?.[host];
        if (!validResources(resources) || fingerprint(resources) !== resourceFingerprint
            || (lane.residency === 'gpu' && !resources.length)
            || protectedUrls.some(url => !validResources(queue.placementResources[url])
                || queue.placementResources[url].some(id => resources.includes(id)))) throw new Error();
        const pref = preference(lane, await getDedicationStatuses());
        if (!pref) throw new Error();
        return judgeSlot(pref, (await listRunning(host)).models, model, digest, contextSize);
    } catch {
        throw failure('CALIBRATION_PLACEMENT_PIN', 409);
    }
}

async function target(lane, pref, residents, models, { settings, digest }) {
    const judge = { ...settings, host: lane.url };
    const expected = canonicalSha256Digest(digest);
    const matches = models.filter(m => exactModelNamesMatch(m?.name || m?.model, judge.model));
    if (!matches.length) return { reason: 'model_missing' };
    const [entry] = matches;
    try {
        // The native judge selector also preserves tag case and folds :latest.
        if (!validJudge(judge) || matches.length !== 1 || normalizeModelTag(entry.name || entry.model) !== judge.model
            || (entry.model && !exactModelNamesMatch(entry.model, judge.model))
            || canonicalSha256Digest(entry.digest) !== expected) return { reason: 'artifact_mismatch' };
    } catch {
        return { reason: 'artifact_mismatch' };
    }
    let pin;
    try {
        pin = judgeSlot(pref, residents, judge.model, expected, judge.num_ctx);
    } catch {
        return { reason: 'slot_unavailable' };
    }
    try {
        const required = executionJudge(judge);
        const frozen = await freezeJudgeConfig(required);
        const contract = buildJudgeQualificationContract(frozen);
        const contractFingerprint = qualificationContractFingerprint(contract);
        if (contractFingerprint && contract.artifact.hostId === lane.id
            && /^[a-f0-9]{64}$/.test(contract.artifact.runtimeFingerprint)
            && canonicalSha256Digest(contract.artifact.digest) === expected
            && Object.entries(required).every(([key, value]) => frozen[key] === value)) {
            return { judge, contractFingerprint, pin };
        }
    } catch { /* Never put a transport error in the placement response. */ }
    return { reason: 'contract_unavailable' };
}

async function placementInventory(judges, hostIds) {
    const lanes = selectedHosts(hostIds);
    try {
        const protectedHosts = protectedBenchmarkHosts();
        const protectedUrls = [...protectedHosts].map(host => new URL(host).origin);
        const endpoints = [...new Set([...lanes.map(lane => lane.url), ...protectedUrls])];
        const observedAt = new Date().toISOString();
        const [queue, runtime, statuses] = await Promise.all([
            listHeavyWork(endpoints), getRuntimeActive(), getDedicationStatuses()
        ]);
        checkSources(queue, endpoints, runtime, statuses);
        const protectedIds = new Set(protectedUrls.flatMap(url => queue.placementResources[url]));
        const hosts = await Promise.all(lanes.map(async lane => {
            const { id: hostId, url: host } = lane;
            const resourceIds = queue.placementResources[host];
            const row = { hostId, host, resourceIds };
            const excluded = reason => ({ ...row, targets: judges.map(() => ({ reason })) });
            if (protectedHosts.has(hostUrlKey(host)) || resourceIds.some(id => protectedIds.has(id))) {
                return excluded('protected_host');
            }
            if (lane.residency === 'gpu' && !resourceIds.length) return excluded('unmapped_gpu');
            if (occupied(runtime, host, resourceIds)) return excluded('runtime_busy');
            const pref = preference(lane, statuses);
            if (!pref) return excluded('host_unavailable');
            try {
                const [residents, inventory] = await Promise.all([listRunning(host), listModels(host)]);
                if (!Array.isArray(inventory?.models)) return excluded('inventory_unavailable');
                const targets = await Promise.all(judges.map(j =>
                    target(lane, pref, residents?.models, inventory.models, j)));
                if (!fresh(pref.live.observation.observedAt)) return excluded('host_unavailable');
                return { ...row, targets };
            } catch {
                return excluded('inventory_unavailable');
            }
        }));
        // A stalled peer must not turn an earlier snapshot into fresh evidence.
        if (!fresh(observedAt) || (queue.observedAt && !fresh(queue.observedAt))) {
            throw failure('CALIBRATION_INVENTORY_UNAVAILABLE', 503);
        }
        return { hosts, jobs: queue.jobs, observedAt: queue.observedAt || observedAt };
    } catch {
        throw failure('CALIBRATION_INVENTORY_UNAVAILABLE', 503);
    }
}

module.exports = { placementInventory, checkPlacementPin };
