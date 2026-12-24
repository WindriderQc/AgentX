'use strict';

jest.mock('../../src/services/heavyWorkMachineCapacity', () => ({
  ...jest.requireActual('../../src/services/heavyWorkMachineCapacity'), localCapacity: jest.fn()
}));
const fs = require('node:fs/promises');
const { localCapacity } = require('../../src/services/heavyWorkMachineCapacity');
const Queue = require('../../models/HeavyWorkQueue');
const queue = require('../../src/services/heavyWorkQueueService');

const policy = {
  version: 1,
  primary: {
    host: 'http://10.0.0.7:3000', issueUrl: 'https://github.com/example/home/issues/12',
    keyPrefix: 'snapshot:', taskId: 'task-one', sourceRef: 'archive routine', suffix: 'uuid',
    receiptRoot: '/private/capture', receiptPrefix: '', receiptName: 'end.json', maxMinutes: 90
  },
  secondary: {
    host: 'http://10.0.0.7:11435', issueUrl: 'https://github.com/example/lab/issues/1',
    keyPrefix: 'eval-', sourceRef: 'calibration', suffix: 'hex32', maxMinutes: 28,
    receiptRoot: '/private/results', receiptPrefix: 'slice-', receiptName: 'end.json'
  },
  limits: { minAvailableMiB: 24576, maxLoad1: 8, maxCpuPressure: 15, maxMemoryPressure: 0.5, maxIoPressure: 5 }
};
const { primary, secondary } = policy;
const submit = (rule, overrides = {}) => {
  const id = rule.suffix === 'uuid' ? '12345678-1234-4234-9234-123456789abc' : 'a'.repeat(32);
  return queue.submit({
    title: 'Synthetic operator work', kind: 'diagnostic', hosts: [rule.host],
    key: rule.keyPrefix + id, estimatedMinutes: rule.maxMinutes,
    source: { type: 'coding', issueUrl: rule.issueUrl, ref: rule.sourceRef, ...(rule.taskId && { taskId: rule.taskId }) },
    executor: { mode: 'operator', receiptRef: rule.receiptRoot + '/' + rule.receiptPrefix + id + '/end.json' },
    ...overrides
  }, 'owner');
};
const exact = () => ({ when: 'at', at: new Date(Date.now() - 2000).toISOString() });
const direct = job => queue.reserve(job.id, { expectedRevision: job.revision, start: exact().at }, 'owner');
const place = job => queue.place(job.id, { expectedRevision: job.revision, ...exact() }, 'owner');
const begin = job => queue.begin(job.id, { expectedRevision: job.revision }, 'owner');
const conflict = { code: 'HEAVY_QUEUE_CONFLICT' };
let config;
beforeEach(async () => {
  await Queue.deleteMany({});
  config = JSON.stringify(policy);
  const read = fs.readFile;
  jest.spyOn(fs, 'readFile').mockImplementation((file, ...args) => file === '/instance/config/heavy-work-sharing.json'
    ? Promise.resolve(config) : read(file, ...args));
  localCapacity.mockReset().mockReturnValue(true);
});
afterEach(() => jest.restoreAllMocks());

test('a bounded slice can join an active capture with verified capacity', async () => {
  const original = await begin(await direct(await submit(primary)));
  const job = await submit(secondary);
  expect(await queue.preview(job.id, { when: 'asap' })).toMatchObject({ fits: true });
  const placed = await place(job);
  expect(placed.reservation.sharing).toMatch(/^local-pair/);
  expect(await begin(placed)).toMatchObject({ state: 'dispatching' });
  expect(localCapacity).toHaveBeenCalledWith(policy.limits);
  expect(await queue.get(original.id)).toMatchObject({ dispatchId: original.dispatchId, state: 'dispatching' });
});

test.each([direct, place])('pressure rechecked at reservation and dispatch, no admission on refusal %#', async reserve => {
  await begin(await direct(await submit(primary)));
  const job = await submit(secondary);
  await queue.preview(job.id, { when: 'asap' });
  localCapacity.mockReturnValue(false);
  await expect(queue.preview(job.id, { when: 'asap' })).rejects.toMatchObject(conflict);
  await expect(reserve(job)).rejects.toMatchObject(conflict);
  localCapacity.mockReturnValue(true);
  const reserved = await reserve(job);
  localCapacity.mockReturnValue(false);
  await expect(begin(reserved)).rejects.toMatchObject(conflict);
  expect(await queue.get(job.id)).toMatchObject({ state: 'reserved', dispatchId: null });
  localCapacity.mockReturnValue(true);
  expect(await begin(reserved)).toMatchObject({ state: 'dispatching' });
});

test('a later priority capture retains first access even when the secondary holds an automatic slot', async () => {
  const booked = await place(await submit(secondary));
  localCapacity.mockReturnValue(false);
  expect(await begin(await direct(await submit(primary)))).toMatchObject({ state: 'dispatching' });
  await expect(begin(booked)).rejects.toMatchObject(conflict);
});

test.each([
  { key: 'unrelated' }, { estimatedMinutes: 31 }, { hosts: [secondary.host, 'http://10.0.0.7:11436'] },
  { source: { type: 'coding', ref: 'other', issueUrl: secondary.issueUrl } },
  { executor: { mode: 'operator', receiptRef: '/private/results/wrong/end.json' } }
])('unverified identities stay exclusive %#', async change => {
  await begin(await direct(await submit(primary)));
  const job = await submit(secondary, change);
  await expect(place(job)).rejects.toMatchObject(conflict);
  await expect(direct(job)).rejects.toMatchObject(conflict);
  expect(localCapacity).not.toHaveBeenCalled();
});

test('loss of the local policy keeps a direct reservation fenced before dispatch', async () => {
  await begin(await direct(await submit(primary)));
  const job = await direct(await submit(secondary));
  config = '{';
  await expect(begin(job)).rejects.toMatchObject(conflict);
});

test('an uncertain capture stays fenced even after its estimated end', async () => {
  const first = await begin(await direct(await submit(primary)));
  await queue.record(first.id, { dispatchId: first.dispatchId, state: 'uncertain', reason: 'lost receipt' }, 'owner');
  await Queue.updateOne({ _id: 'heavy-work' }, { $set: { 'jobs.0.reservation.end': new Date(0).toISOString() } });
  const job = await submit(secondary);
  await expect(place(job)).rejects.toMatchObject(conflict);
  await expect(direct(job)).rejects.toMatchObject(conflict);
});

test('a lookalike priority request cannot join a direct secondary', async () => {
  await begin(await direct(await submit(secondary)));
  const job = await submit(primary, { key: 'wrong' });
  await expect(direct(job)).rejects.toMatchObject(conflict);
});

test('a changed policy cannot narrow a previous booking', async () => {
  const booked = await direct(await submit(secondary));
  await begin(await direct(await submit(primary)));
  config = JSON.stringify({ ...policy, limits: { ...policy.limits, maxLoad1: 7 } });
  await expect(begin(booked)).rejects.toMatchObject(conflict);
});
