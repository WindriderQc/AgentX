'use strict';
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Checkpoint = require('../../models/ProfilerStageCheckpoint');
const { openStageCheckpoint, readStageCheckpoint, listUnfinishedFullModels } = require('../../src/services/profiler/profilerStageCheckpoint');
const { createQueueReceipt, saveQueueReceipt, findQueueReceipt, readQueueProgress } =
  require('../../src/services/profiler/profilerQueueReceipt');

let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); }, 120000);
beforeEach(() => Checkpoint.deleteMany({}));

test('durable queue progress preserves the exact identity and distinguishes lost live progress from completion', async () => {
  const tracker = { queueId: 'fixture-operation', queueRequestId: 'fixture-request', hostId: 'lane', depth: 'full',
    status: 'running', launchConfirmed: true, models: [{ name: 'candidate', status: 'pending' }] };
  await createQueueReceipt(tracker);
  expect(await findQueueReceipt(tracker.queueRequestId)).toEqual({
    queueId: tracker.queueId, queueRequestId: tracker.queueRequestId, hostId: tracker.hostId
  });
  expect(await readQueueProgress(tracker.queueId)).toMatchObject({ queueStatus: 'interrupted', launchConfirmed: true });
  tracker.status = 'completed';
  tracker.models[0].status = 'completed';
  await saveQueueReceipt(tracker);
  expect(await readQueueProgress(tracker.queueId)).toMatchObject({
    queueStatus: 'completed', models: [{ name: 'candidate', status: 'completed' }]
  });
});

test('a checkpoint stop happens after the new stage is visible to a fresh admission', async () => {
  const first = await open('pause', { afterCheckpoint: () => { throw new Error('pause requested'); } });
  await expect(first.measure('throughput', () => ({ measured: true }))).rejects.toThrow('pause requested');
  const second = await open('continue');
  const repeat = jest.fn();
  expect(await second.measure('throughput', repeat)).toEqual({ measured: true });
  expect(repeat).not.toHaveBeenCalled();
});

test('an expired driver observation refuses resume without replacing a measured GPU checkpoint', async () => {
  const measured = { ...artifact, runtime: { ...artifact.runtime, gpuDriver: '999.1.2' } };
  const first = await open('before-expiry', { artifact: measured });
  await first.measure('throughput', () => ({ measured: true }));
  await expect(open('after-expiry', { artifact })).rejects.toMatchObject({ code: 'PROFILER_RESUME_IDENTITY_UNAVAILABLE' });
  const resumed = await open('fresh-observation', { artifact: measured });
  expect(resumed.summary().seriesId).toBe(first.summary().seriesId);
  expect(await resumed.measure('throughput', () => { throw new Error('rerun'); })).toEqual({ measured: true });
});

const artifact = { model: 'candidate', hostId: 'lane', hostUrl: 'http://lane.test', digest: 'd'.repeat(64),
  runtimeFingerprint: 'r'.repeat(64), registryQualified: true, runtime: { ollamaVersion: 'test-version' } };
function open(epoch, input = {}, overrides = {}) {
  return openStageCheckpoint({ depth: 'full', artifact, settings: { fullPhaseRepeats: 5 }, residents: [],
    siblingEndpoints: [], notify: jest.fn(), ...input }, {
    getAuthority: () => ({ ownerEpoch: epoch, workloadId: 'run-' + epoch, assertSettled: jest.fn() }),
    getPreference: async () => ({ pinnedModels: [] }), published: async () => false, contextCurrent: async () => true,
    ...overrides
  });
}
test('a new admitted writer measures only unfinished stages and matrix cells, then clears working data', async () => {
  const first = await open('one');
  const count = jest.fn(() => ({ tokensPerSec: 12 }));
  await first.measure('throughput', count);
  await first.measure('context_probe', () => ({ _id: 'snapshot', testedNumCtx: 4096 }));
  await first.saveCell('p512d64', { cell: { status: 'pass' }, nextFillScale: 1.2 });
  await expect(first.measure('prefill_decode_matrix', () => { throw Error('interrupted'); })).rejects.toThrow('interrupted');
  expect(await readStageCheckpoint('lane', 'candidate')).toMatchObject({ stages: ['throughput', 'context_probe'], matrixCells: 1 });
  const second = await open('two');
  expect(await second.measure('throughput', count)).toEqual({ tokensPerSec: 12 });
  expect(count).toHaveBeenCalledTimes(1);
  expect(second.readCell('p512d64').nextFillScale).toBe(1.2);
  expect(second.readCell('p512d256')).toBeNull();
  await second.measure('prefill_decode_matrix', () => ({ cellCount: 2 }));
  expect(second.summary().stages.throughput.workloadId).toBe('run-one');
  expect(second.summary().stages.prefill_decode_matrix.workloadId).toBe('run-two');
  await expect(first.saveCell('p512d256', {})).rejects.toThrow('writer changed');
  await second.finish();
  expect(await readStageCheckpoint('lane', 'candidate')).toBeNull();
});
test('resumes compatible measurements when a saved agent session used an older scoring contract', async () => {
  const first = await open('old');
  const throughput = jest.fn(() => ({ tokensPerSec: 12 }));
  await first.measure('throughput', throughput);
  await first.measure('agent_workload', () => ({ version: 2 }));
  const second = await open('new');
  const updated = jest.fn(() => ({ version: 3 }));
  const current = saved => saved.version === 3;
  expect(await second.measure('throughput', throughput)).toEqual({ tokensPerSec: 12 });
  expect(await second.measure('agent_workload', updated, current)).toEqual({ version: 3 });
  const third = await open('resume');
  expect(await third.measure('agent_workload', updated, current)).toEqual({ version: 3 });
  expect(throughput).toHaveBeenCalledTimes(1);
  expect(updated).toHaveBeenCalledTimes(1);
});

test.each(['changed settings', 'changed runtime', 'changed pins', 'changed residents', 'replaced context', 'published'])(
  'discards incompatible or completed measurements after %s', async change => {
    const first = await open('one');
    await first.measure('context_probe', () => ({ _id: 'snapshot', testedNumCtx: 4096 }));
    const input = {}, overrides = {};
    if (change === 'changed settings') input.settings = { fullPhaseRepeats: 6 };
    if (change === 'changed runtime') input.artifact = { ...artifact, runtime: { ollamaVersion: 'another' } };
    if (change === 'changed pins') overrides.getPreference = async () => ({ pinnedModels: [{ model: 'companion' }] });
    if (change === 'changed residents') input.residents = [{ model: 'companion', context: 2048 }];
    if (change === 'replaced context') overrides.contextCurrent = async () => false;
    if (change === 'published') overrides.published = async () => true;
    const other = await open('two', input, overrides);
    expect(other.summary().stages).toEqual({});
    expect(other.summary().seriesId).not.toBe(first.summary().seriesId);
});
test('a runtime request that lacks a terminal receipt cannot checkpoint its result', async () => {
  let uncertain = false;
  const stages = await open('one', {}, { getAuthority: () => ({ ownerEpoch: 'one', workloadId: 'run-one',
    assertSettled: () => { if (uncertain) throw Error('pending native request'); } }) });
  await stages.measure('throughput', () => ({ measured: true }));
  await expect(stages.measure('generation_stability', () => { uncertain = true; return { sample: 1 }; }))
    .rejects.toThrow('pending native request');
  expect((await readStageCheckpoint('lane', 'candidate')).stages).toEqual(['throughput']);
});
test('a non-journaled or unreadable host runs directly without saving or adopting staged evidence', async () => {
  const a = await open('one', {}, { getAuthority: () => null });
  const b = await open('two', {}, { getPreference: async () => undefined });
  for (const stages of [a, b]) {
    expect(await stages.measure('throughput', () => 42)).toBe(42);
    expect(stages.summary()).toBeNull();
  }
  expect(await Checkpoint.countDocuments()).toBe(0);
});

test('keeps successful cells when a matrix reports a settled error and the next stage is interrupted', async () => {
  const first = await open('one');
  await first.saveCell('p512d64', { cell: { status: 'pass' }, nextFillScale: 1.2 });
  await first.measure('prefill_decode_matrix', () => ({ cells: [{ status: 'pass' }, { status: 'error' }] }));
  expect(await listUnfinishedFullModels('lane', ['candidate:latest', 'other'])).toEqual(new Set(['candidate:latest']));
  const second = await open('two');
  expect(second.readCell('p512d64').cell.status).toBe('pass');
  const complete = jest.fn(() => ({ cells: [{ status: 'pass' }, { status: 'pass' }] }));
  await second.measure('prefill_decode_matrix', complete);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(await second.measure('prefill_decode_matrix', complete)).toEqual({ cells: [{ status: 'pass' }, { status: 'pass' }] });
  expect(complete).toHaveBeenCalledTimes(1);
});
