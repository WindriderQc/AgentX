'use strict';

jest.mock('../../../src/helpers/ollamaHostConfig', () => ({ getConfiguredHosts: jest.fn() }));
jest.mock('../../../src/clients/coreApiClient', () => ({ getDedicationStatuses: jest.fn() }));
jest.mock('../../../src/clients/coreCoverageReads', () => ({ getRuntimeActive: jest.fn() }));
jest.mock('../../../src/clients/coreHeavyQueue', () => ({ listHeavyWork: jest.fn() }));
jest.mock('../../../src/clients/ollamaClient', () => ({ listRunning: jest.fn(), listModels: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeExecutionContract', () => ({ freezeJudgeConfig: jest.fn() }));
jest.mock('../../../src/services/benchmark/calibrationSeries', () => ({}));
jest.mock('../../../src/services/benchmark/judgeQualification', () => ({}));
jest.mock('../../../src/services/benchmark/judgeReadiness', () => ({}));
jest.mock('../../../models/JudgeCalibrationSeries', () => ({}));

const { getConfiguredHosts } = require('../../../src/helpers/ollamaHostConfig');
const { getDedicationStatuses } = require('../../../src/clients/coreApiClient');
const { getRuntimeActive } = require('../../../src/clients/coreCoverageReads');
const { listHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { listModels, listRunning } = require('../../../src/clients/ollamaClient');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { CANDIDATE_SCORER_VERSION } = require('../../../src/services/scoring/candidateRubric');
const { placementInventory, checkPlacementPin } = require('../../../src/services/benchmark/calibrationPlacementInventory');

const host = 'http://cpu.test:11435';
const other = 'http://other.test:11435';
const model = 'judge:one';
const digest = 'a'.repeat(64);
const settings = { model, num_ctx: 8192, num_predict: 800, timeout: 60000, temperature: 0.1,
    seed: 7, max_retries: 2, think: false, voting_count: 1, scorerVersion: CANDIDATE_SCORER_VERSION };
const judges = [{ settings, digest }, { settings: { ...settings, model: 'judge:two' }, digest: 'b'.repeat(64) }];
const oldProtected = process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
const pinDigest = 'c'.repeat(64);
const { fingerprint } = require('../../../../shared/workerContract');
const currentPin = () => checkPlacementPin(host, model, digest, settings.num_ctx, fingerprint(queue.placementResources[host]));
const check = async () => (await placementInventory(judges, ['first'])).hosts[0].targets[0];

let configured, pref, residents, models, queue, runtime;
function contract(judge) {
    return { ...judge, execution_contract: {
        schema: 'agentx.benchmark-judge-execution/v1', num_ctx: judge.num_ctx,
        artifact: { host: judge.host, hostId: 'first', model: judge.model, digest, runtimeFingerprint: 'd'.repeat(64) }
    } };
}

beforeEach(() => {
    jest.resetAllMocks();
    delete process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
    configured = [{ id: 'first', url: host, residency: 'cpu', maxInflight: 1 },
        { id: 'second', url: other, residency: 'cpu', maxInflight: 1 }];
    const pin = { model: 'resident:one', contextSize: 4096, autoRestore: true, keepAlive: -1 };
    const observedAt = new Date().toISOString();
    pref = { hostUrl: host, hostKey: 'first', status: 'ready', maxConcurrentModels: 2, pinnedModels: [pin],
        live: { online: true, status: 'ready', allPinnedLoaded: true, observation: { status: 'fresh', observedAt },
            gpuHealth: { status: 'healthy', residency: 'cpu' },
            runningModels: [{ name: pin.model, contextLength: pin.contextSize }] } };
    models = [{ name: model, digest }];
    residents = [{ name: pin.model, digest: pinDigest, context_length: pin.contextSize, size_vram: 0,
        expires_at: '2319-01-01T00:00:00Z' }];
    queue = { authority: 'core.heavy-work-queue', available: true, jobs: [{ id: 'one', state: 'requested' }],
        count: 1, placementResources: { [host]: [], [other]: [] }, observedAt };
    runtime = { physicalResources: { configurationValid: true, mappingChangeBlocked: false },
        maintenance: null, drain: null, hostControls: [], workloads: [], inferences: [], coreWriters: [] };
    getConfiguredHosts.mockReturnValue(configured);
    getDedicationStatuses.mockResolvedValue([pref]);
    getRuntimeActive.mockResolvedValue(runtime);
    listHeavyWork.mockResolvedValue(queue);
    listModels.mockResolvedValue({ models });
    listRunning.mockResolvedValue({ models: residents });
    freezeJudgeConfig.mockImplementation(async judge => contract(judge));
});

afterEach(() => {
    if (oldProtected === undefined) delete process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
    else process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = oldProtected;
});

test('confines inventory reads to selected hosts and returns the native execution fingerprint', async () => {
    const pin = { model: 'resident:one', contextSize: 4096, digest: 'sha256:' + pinDigest };
    const result = await placementInventory(judges, ['first']);
    expect(result).toEqual({ observedAt: queue.observedAt, jobs: queue.jobs, hosts: [{
        hostId: 'first', host, resourceIds: [], targets: [
            { judge: { ...settings, host }, contractFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), pin },
            { reason: 'model_missing' }
        ]
    }] });
    expect(listHeavyWork).toHaveBeenCalledWith([host]);
    expect(listRunning).toHaveBeenCalledTimes(1);
    expect(listRunning).toHaveBeenCalledWith(host);
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(listModels).toHaveBeenCalledWith(host);
    expect(freezeJudgeConfig).toHaveBeenCalledTimes(1);
    expect(freezeJudgeConfig.mock.calls[0][0]).not.toHaveProperty('scorerVersion');
    await expect(currentPin()).resolves.toEqual(pin);
    expect(getRuntimeActive).toHaveBeenCalledTimes(1);
});

test.each([undefined, [], ['first', 'first'], ['first', 'unknown'], [host], ['first', other]].map(ids => [ids]))(
    'rejects an invalid selection %j before inventory reads', async ids => {
        await expect(placementInventory(judges, ids)).rejects.toMatchObject({ code: 'CALIBRATION_INVALID_HOSTS' });
        expect(listHeavyWork).not.toHaveBeenCalled();
        expect(getDedicationStatuses).not.toHaveBeenCalled();
        expect(listRunning).not.toHaveBeenCalled();
    });

test.each([
    ['missing topology', () => { delete queue.placementResources[host]; }],
    ['stale queue', () => { queue.observedAt = '1990-01-01T00:00:00Z'; }],
    ['incomplete queue', () => { queue.count++; }],
    ['uncertain request with unknown hosts', () => { queue.jobs[0].state = 'uncertain'; }],
    ['changed mapping', () => { runtime.physicalResources.mappingChangeBlocked = true; }],
    ['partial runtime', () => { delete runtime.workloads; }],
    ['transport failure', () => { listHeavyWork.mockRejectedValue(new Error('private details')); }]
])('fails closed with a generic error on %s', async (_label, mutate) => {
    mutate();
    await expect(check()).rejects.toMatchObject({ statusCode: 503, message: 'CALIBRATION_INVENTORY_UNAVAILABLE' });
    expect(listModels).not.toHaveBeenCalled();
});

test.each([
    ['maintenance', () => { runtime.maintenance = {}; }],
    ['drain', () => { runtime.drain = {}; }],
    ['host pause', () => { runtime.hostControls.push({ active: true, hostnames: ['cpu.test'], hosts: [host], resourceIds: [] }); }],
    ['same machine', () => { runtime.workloads.push({ hosts: ['http://cpu.test:1234'], resourceIds: [] }); }],
    ['shared device', () => { queue.placementResources[host] = ['device']; runtime.inferences.push({ host: other, resourceIds: ['device'] }); }],
    ['unknown occupation', () => { runtime.workloads.push({}); }]
])('excludes a busy runtime before probing it for %s', async (_label, mutate) => {
    mutate();
    await expect(check()).resolves.toEqual({ reason: 'runtime_busy' });
    expect(listRunning).not.toHaveBeenCalled();
});

test('other workloads stay independent and protected devices include physical aliases', async () => {
    runtime.workloads.push({ hosts: [other], resourceIds: ['other'] });
    process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = other;
    await expect(check()).resolves.toHaveProperty('pin');
    expect(listHeavyWork).toHaveBeenCalledWith([host, other]);
    queue.placementResources[host] = queue.placementResources[other] = ['shared'];
    await expect(check()).resolves.toEqual({ reason: 'protected_host' });
    process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = host;
    await expect(currentPin()).rejects.toMatchObject({ code: 'CALIBRATION_PLACEMENT_PIN' });
    expect(listRunning).toHaveBeenCalledTimes(1);
});

test.each([
    ['session hold', () => { pref.sessionHold = { holdId: 'one' }; }],
    ['claim', () => { pref.benchmarkClaim = { batchId: 'one' }; }],
    ['drift', () => { pref.hostKeyDrift = {}; }],
    ['stale', () => { pref.live.observation.observedAt = '1990-01-01T00:00:00Z'; }],
    ['unknown', () => { pref.live.observation.status = 'unavailable'; }],
    ['overfull', () => { pref.pinnedModels.push(pref.pinnedModels[0]); }],
    ['unverified', () => { pref.live.gpuHealth.status = 'unknown'; }],
    ['other occupant', () => { residents.push({ name: 'other' }); }],
    ['wrong context', () => { residents[0].context_length++; }],
    ['non-permanent', () => { residents[0].expires_at = null; }],
    ['digest alias', () => { residents[0].digest = digest; }]
])('refuses %s at planning and admission', async (_label, mutate) => {
    mutate();
    await expect(check()).resolves.toHaveProperty('reason');
    await expect(currentPin()).rejects.toMatchObject({ code: 'CALIBRATION_PLACEMENT_PIN' });
    expect(freezeJudgeConfig).not.toHaveBeenCalled();
});

test('a failed read on one host does not suppress a second host or disclose the error', async () => {
    getDedicationStatuses.mockResolvedValue([pref, { ...pref, hostUrl: other, hostKey: 'second' }]);
    listModels.mockImplementation(async url => {
        if (url === other) throw new Error('private details');
        return { models };
    });
    const { hosts } = await placementInventory(judges, ['second', 'first']);
    expect(hosts[0].targets).toEqual(judges.map(() => ({ reason: 'inventory_unavailable' })));
    expect(hosts[1].targets[0]).toHaveProperty('pin');
});

test.each([
    ['duplicate', () => { models.push(models[0]); }],
    ['different digest', () => { models[0].digest = pinDigest; }],
    ['wrong case', () => { models[0].name = model.toUpperCase(); }]
])('rejects a %s tag before resolving a contract', async (_label, mutate) => {
    mutate();
    await expect(check()).resolves.toEqual({ reason: 'artifact_mismatch' });
    expect(freezeJudgeConfig).not.toHaveBeenCalled();
});

test.each([
    ['identity', value => { value.execution_contract.artifact.hostId = 'second'; }],
    ['digest', value => { value.execution_contract.artifact.digest = pinDigest; }],
    ['runtime', value => { delete value.execution_contract.artifact.runtimeFingerprint; }],
    ['invalid runtime fingerprint', value => { value.execution_contract.artifact.runtimeFingerprint = 'unknown'; }],
    ['context', value => { value.num_ctx++; }],
    ['settings', value => { value.temperature++; }]
])('rejects a changed execution %s', async (_label, mutate) => {
    freezeJudgeConfig.mockImplementation(async judge => {
        const result = contract(judge);
        mutate(result);
        return result;
    });
    await expect(check()).resolves.toEqual({ reason: 'contract_unavailable' });
});

test('an empty newly initialized queue can still return a verified physical mapping', async () => {
    Object.assign(queue, { jobs: [], count: 0 });
    delete queue.observedAt;
    await expect(check()).resolves.toHaveProperty('pin');
    queue.observedAt = '1990-01-01T00:00:00Z';
    await expect(check()).rejects.toMatchObject({ statusCode: 503 });
});

test('a dedicated CPU requires one slot, one in-flight request and two empty resident reads', async () => {
    Object.assign(pref, { maxConcurrentModels: 1, pinnedModels: [], status: 'idle' });
    Object.assign(pref.live, { status: 'idle', runningModels: [], allPinnedLoaded: false });
    pref.live.gpuHealth.status = 'not_applicable';
    residents.length = 0;
    await expect(check()).resolves.toHaveProperty('pin', null);
    await expect(currentPin()).resolves.toBeNull();
    configured[0].maxInflight = 2;
    await expect(check()).resolves.toHaveProperty('reason');
    configured[0].maxInflight = 1;
    residents.push({ name: 'other' });
    await expect(currentPin()).rejects.toMatchObject({ code: 'CALIBRATION_PLACEMENT_PIN' });
    residents.length = 0;
    configured[0].residency = pref.live.gpuHealth.residency = 'gpu';
    await expect(check()).resolves.toHaveProperty('reason');
});

test.each(['cpu', 'gpu'])('reuses an exact, permanent %s judge without a second resident', async residency => {
    configured[0].residency = pref.live.gpuHealth.residency = residency;
    if (residency === 'gpu') {
        await expect(check()).resolves.toHaveProperty('reason', 'unmapped_gpu');
        queue.placementResources[host] = ['physical'];
    }
    pref.maxConcurrentModels = 1;
    const contextSize = settings.num_ctx;
    Object.assign(pref.pinnedModels[0], { model, contextSize });
    Object.assign(pref.live.runningModels[0], { name: model, contextLength: contextSize });
    Object.assign(residents[0], { name: model, digest, context_length: contextSize,
        size: 100, size_vram: residency === 'gpu' ? 100 : 0 });
    const expected = { model, contextSize, digest: 'sha256:' + digest };
    await expect(check()).resolves.toHaveProperty('pin', expected);
    await expect(currentPin()).resolves.toEqual(expected);
    await expect(checkPlacementPin(host, model, digest, contextSize + 1, fingerprint(queue.placementResources[host]))).rejects.toMatchObject({ statusCode: 409 });
    residents[0].size_vram = 50;
    await expect(check()).resolves.toHaveProperty('reason');
    residents[0].size_vram = residency === 'gpu' ? 100 : 0;
    residents[0].digest = pinDigest;
    await expect(currentPin()).rejects.toMatchObject({ statusCode: 409 });
    residents[0].digest = digest;
    residents.push({ name: 'other' });
    await expect(check()).resolves.toHaveProperty('reason');
});

test('a GPU cannot supply an empty temporary slot next to a different pin', async () => {
    configured[0].residency = pref.live.gpuHealth.residency = 'gpu';
    queue.placementResources[host] = ['physical'];
    await expect(check()).resolves.toEqual({ reason: 'slot_unavailable' });
    await expect(currentPin()).rejects.toMatchObject({ statusCode: 409 });
});

function configureGpuPair() {
    configured[0].residency = pref.live.gpuHealth.residency = 'gpu';
    queue.placementResources[host] = ['device'];
    pref.pinnedModels[0].contextSize = 0;
    pref.pinnedModels.push({ model, contextSize: settings.num_ctx, autoRestore: true, keepAlive: -1 });
    pref.live.runningModels.unshift({ name: model, contextLength: settings.num_ctx });
    Object.assign(residents[0], { size: 50, size_vram: 50 });
    residents.push({ name: model, context_length: settings.num_ctx, digest, size: 100, size_vram: 100,
        expires_at: residents[0].expires_at });
}

test('an exact pinned GPU judge keeps its companion model untouched in either resident order', async () => {
    configureGpuPair();
    const pin = await currentPin();
    expect(pin.sibling).toMatchObject({ contextSize: 4096, configuredContext: 0 });
    expect(await check()).toHaveProperty('pin', pin);
    residents.reverse();
    expect(await currentPin()).toEqual(pin);
    residents[1].context_length = 4095;
    await expect(currentPin()).rejects.toMatchObject({ statusCode: 409 });
    residents[1].context_length = 4096;
    residents[1].size_vram = 5;
    await expect(check()).resolves.toEqual({ reason: 'slot_unavailable' });
});

test('native pin recheck refuses topology drift and newly protected aliases', async () => {
    const prior = fingerprint(queue.placementResources[host]);
    queue.placementResources[host] = ['other-device'];
    await expect(checkPlacementPin(host, model, digest, settings.num_ctx, prior)).rejects.toMatchObject({ statusCode: 409 });
    queue.placementResources[other] = ['other-device'];
    process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = other;
    await expect(currentPin()).rejects.toMatchObject({ statusCode: 409 });
});

test.each(['temporary CPU slot', 'pinned GPU judge', 'GPU companion'])(
    'binds thread and draft settings in the placement proof for the %s', async role => {
        if (role !== 'temporary CPU slot') configureGpuPair();
        const entry = pref.pinnedModels[role === 'pinned GPU judge' ? 1 : 0];
        const observed = pin => role === 'GPU companion' ? pin.sibling : pin;
        const initial = (await check()).pin;
        expect(observed(initial)).not.toHaveProperty('draftNumPredict');
        expect(observed(initial)).not.toHaveProperty('numThread');
        entry.draftNumPredict = 0;
        const disabled = await currentPin();
        expect(observed(disabled).draftNumPredict).toBe(0);
        expect(fingerprint(disabled)).not.toBe(fingerprint(initial));
        expect((await check()).pin).toEqual(disabled);
        entry.draftNumPredict = 4;
        const drafting = await currentPin();
        expect(fingerprint(drafting)).not.toBe(fingerprint(disabled));
        entry.numThread = 6;
        const threaded = (await check()).pin;
        expect(observed(threaded)).toMatchObject({ draftNumPredict: 4, numThread: 6 });
        expect(fingerprint(threaded)).not.toBe(fingerprint(drafting));
        expect(await currentPin()).toEqual(threaded);
        entry.numThread = 8;
        expect(fingerprint(await currentPin())).not.toBe(fingerprint(threaded));
    });
