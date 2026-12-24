'use strict';

const { claimHostForBenchmark, heartbeatBenchmarkClaim, releaseBenchmarkClaim } = require('../../../src/clients/coreBenchmarkClaims');
const { claimReplayJudge } = require('../../../src/services/benchmark/replayJudgeClaim');

jest.mock('../../../src/clients/coreBenchmarkClaims', () => ({
    claimHostForBenchmark: jest.fn(), heartbeatBenchmarkClaim: jest.fn(), releaseBenchmarkClaim: jest.fn()
}));

const host = 'http://local.test:11434';
const workloadId = 'grade-replay:example';
const pin = { model: 'resident', digest: 'sha256:' + 'a'.repeat(64), contextSize: 4096 };
const profile = { host, pin };
const identityDigest = 'b'.repeat(64);
const options = { source: 'grade-replay', owner: 'agentx-benchmark' };
let lifecycle, pref, snapshot;

beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    const controller = new AbortController();
    lifecycle = { workloadId, signal: controller.signal, assertActive: jest.fn(),
        cancel: jest.fn(reason => controller.abort(reason)) };
    snapshot = { exact: true, identityDigest, residents: [
        { model: 'resident:latest', digest: 'a'.repeat(64), contextLength: 4096, keepAlive: -1 }
    ] };
    pref = { pinnedModels: [{ model: pin.model, contextSize: pin.contextSize }],
        benchmarkClaim: { preClaimRuntime: snapshot, claimGeneration: 'private' } };
    claimHostForBenchmark.mockResolvedValue({ claimed: true, pref });
    heartbeatBenchmarkClaim.mockResolvedValue({ heartbeat: true });
    releaseBenchmarkClaim.mockResolvedValue({ released: true, releaseReceipt: { claimGeneration: 'private' } });
});
afterEach(() => jest.useRealTimers());

test('binds host and workload to the native claim and emits only its verified public projection', async () => {
    const claim = await claimReplayJudge(lifecycle, profile);
    expect(claimHostForBenchmark).toHaveBeenCalledWith(host, workloadId, expect.any(Number), options);
    expect(heartbeatBenchmarkClaim).toHaveBeenCalledWith(host, workloadId, expect.any(Number), options);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(heartbeatBenchmarkClaim).toHaveBeenCalledTimes(3);
    claim.assertActive();
    const result = await claim.release();
    expect(result).toEqual({ restored: true, snapshotIdentity: identityDigest });
    expect(releaseBenchmarkClaim).toHaveBeenCalledWith(host, workloadId);
    await expect(claim.release()).resolves.toEqual(result);
    expect(releaseBenchmarkClaim).toHaveBeenCalledTimes(1);
    expect(() => claim.assertActive()).toThrow('REPLAY_JUDGE_CLAIM_STOPPED');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(heartbeatBenchmarkClaim).toHaveBeenCalledTimes(3);
});

test.each([
    ['configured pin', () => { pref.pinnedModels[0].model = 'other'; }],
    ['second pin', () => { pref.pinnedModels.push({ model: 'extra' }); }],
    ['configured context', () => { pref.pinnedModels[0].contextSize = 1024; }],
    ['inexact snapshot', () => { snapshot.exact = false; }],
    ['absent resident', () => { snapshot.residents = []; }],
    ['second resident', () => { snapshot.residents.push({ model: 'extra' }); }],
    ['resident name', () => { snapshot.residents[0].model = 'other'; }],
    ['resident digest', () => { snapshot.residents[0].digest = 'c'.repeat(64); }],
    ['invalid digest', () => { snapshot.residents[0].digest = 'abc'; }],
    ['resident context', () => { snapshot.residents[0].contextLength = 1024; }],
    ['expiring resident', () => { snapshot.residents[0].keepAlive = 60; }]
])('restores before refusing a changed %s', async (_, change) => {
    change();
    await expect(claimReplayJudge(lifecycle, profile)).rejects.toMatchObject({
        code: 'REPLAY_JUDGE_PIN_MISMATCH', retainAdmission: false
    });
    expect(heartbeatBenchmarkClaim).not.toHaveBeenCalled();
    expect(releaseBenchmarkClaim).toHaveBeenCalledTimes(1);
});

test('retains authority if restoration after pin drift fails', async () => {
    snapshot.residents = [];
    releaseBenchmarkClaim.mockResolvedValue({ released: false });
    await expect(claimReplayJudge(lifecycle, profile)).rejects.toMatchObject({
        code: 'REPLAY_JUDGE_RELEASE_UNCONFIRMED', retainAdmission: true
    });
    expect(releaseBenchmarkClaim).toHaveBeenCalledTimes(1);
});

test('a conflict refuses the replay without touching the other claim', async () => {
    claimHostForBenchmark.mockResolvedValue({ claimed: false });
    await expect(claimReplayJudge(lifecycle, profile)).rejects.toMatchObject({
        code: 'REPLAY_JUDGE_CLAIM_REFUSED', retainAdmission: false
    });
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('does not repeat native cleanup after an ambiguous acquisition', async () => {
    claimHostForBenchmark.mockRejectedValue(Object.assign(new Error('lost'), { retainAdmission: true }));
    await expect(claimReplayJudge(lifecycle, profile)).rejects.toMatchObject({ retainAdmission: true });
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('the first heartbeat must succeed before handing off the host', async () => {
    heartbeatBenchmarkClaim.mockResolvedValue({ heartbeat: false });
    await expect(claimReplayJudge(lifecycle, profile)).rejects.toMatchObject({
        code: 'REPLAY_JUDGE_CLAIM_LOST', retainAdmission: true
    });
    expect(lifecycle.signal.aborted).toBe(true);
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('cancels active scoring on heartbeat failure and drains for recovery without releasing', async () => {
    const claim = await claimReplayJudge(lifecycle, profile);
    heartbeatBenchmarkClaim.mockRejectedValue(new Error('lost'));
    await jest.advanceTimersByTimeAsync(90_000);
    expect(lifecycle.cancel).toHaveBeenCalledTimes(1);
    expect(() => claim.assertActive()).toThrow('REPLAY_JUDGE_CLAIM_LOST');
    await claim.drain();
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('waits for an in-flight heartbeat before release and never renews concurrently', async () => {
    const claim = await claimReplayJudge(lifecycle, profile);
    let finish;
    heartbeatBenchmarkClaim.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await jest.advanceTimersByTimeAsync(90_000);
    expect(heartbeatBenchmarkClaim).toHaveBeenCalledTimes(2);
    const release = claim.release();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
    finish({ heartbeat: true });
    await expect(release).resolves.toMatchObject({ restored: true });
    expect(releaseBenchmarkClaim).toHaveBeenCalledTimes(1);
});

test('drain hands off an uncertain admission without restoring or renewing', async () => {
    const claim = await claimReplayJudge(lifecycle, profile);
    await claim.drain();
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(claim.release()).rejects.toMatchObject({ retainAdmission: true });
    expect(heartbeatBenchmarkClaim).toHaveBeenCalledTimes(1);
    expect(releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('an ambiguous release is terminal even for concurrent cleanup callers', async () => {
    const claim = await claimReplayJudge(lifecycle, profile);
    releaseBenchmarkClaim.mockRejectedValue(new Error('lost'));
    const attempts = await Promise.allSettled([claim.release(), claim.release()]);
    for (const attempt of attempts) expect(attempt).toMatchObject({ status: 'rejected', reason: { retainAdmission: true } });
    expect(releaseBenchmarkClaim).toHaveBeenCalledTimes(1);
});
