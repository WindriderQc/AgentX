'use strict';

jest.mock('../../src/services/heavyWorkMachineCapacity', () => ({
  independentDeviceCapacity: jest.fn(),
  localCapacity: jest.fn()
}));

const { independentDeviceCapacity } = require('../../src/services/heavyWorkMachineCapacity');
const Queue = require('../../models/HeavyWorkQueue');
const Archive = require('../../models/HeavyWorkQueueArchive');
const queue = require('../../src/services/heavyWorkQueueService');

const A = 'http://10.0.0.5:11434';
const B = 'http://10.0.0.5:11435';
const ALIAS = 'http://10.0.0.5:11436';
const UNMAPPED = 'http://10.0.0.5:11437';
const original = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
const conflict = { code: 'HEAVY_QUEUE_CONFLICT', statusCode: 409 };

const profile = (key, host) => queue.submit({
  key, title: `Synthetic ${key}`, kind: 'profiler', hosts: [host], estimatedMinutes: 30,
  source: { type: 'coding', ref: 'synthetic-session' },
  executor: { hostId: key, depth: 'full', skipRecentDays: 0, modelNames: ['synthetic:model'] }
}, 'test');
const currentSlot = () => ({ when: 'at', at: new Date(Date.now() - 1000).toISOString() });
const place = (job, slot = currentSlot()) =>
  queue.place(job.id, { expectedRevision: job.revision, ...slot }, 'test');
const reserve = job =>
  queue.reserve(job.id, { expectedRevision: job.revision, start: currentSlot().at }, 'test');
const begin = job => queue.begin(job.id, { expectedRevision: job.revision }, 'test');
const running = async job => {
  const started = await begin(job);
  return queue.record(job.id, {
    dispatchId: started.dispatchId, state: 'running', operationId: `native-${job.key}`
  }, 'test');
};

beforeEach(async () => {
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
    { id: 'device-a', endpoints: [A, ALIAS] },
    { id: 'device-b', endpoints: [B] }
  ]);
  independentDeviceCapacity.mockReset().mockResolvedValue(true);
  await Queue.deleteMany({});
  await Archive.deleteMany({});
});

afterAll(() => {
  if (original === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  else process.env.AGENTX_RUNTIME_RESOURCES_JSON = original;
});

test('preview, placement and dispatch share a machine with a running profile on a different device', async () => {
  const first = await running(await place(await profile('first', A)));
  const second = await profile('second', B);
  const slot = currentSlot();
  await expect(queue.preview(second.id, slot)).resolves.toMatchObject({ fits: true, start: slot.at });
  const booked = await place(second, slot);
  expect(booked.reservation).toMatchObject({ when: 'at', start: slot.at });
  expect(booked.reservation).toHaveProperty('sharing');
  await expect(begin(booked)).resolves.toMatchObject({ state: 'dispatching', resourceIds: ['device-b'] });
  expect(await queue.get(first.id)).toMatchObject({ state: 'running', dispatchId: first.dispatchId });
  expect(independentDeviceCapacity).toHaveBeenCalledWith(new URL(A).hostname);
});

test('placement checks capacity again after a successful preview', async () => {
  await running(await place(await profile('first', A)));
  const second = await profile('second', B);
  const slot = currentSlot();
  await expect(queue.preview(second.id, slot)).resolves.toMatchObject({ fits: true });
  independentDeviceCapacity.mockResolvedValue(false);
  await expect(place(second, slot)).rejects.toMatchObject(conflict);
  expect(await queue.get(second.id)).toMatchObject({ state: 'requested', revision: second.revision });
});

test('saturation at begin leaves the reservation untouched and allows a later start with the same identity', async () => {
  await running(await place(await profile('first', A)));
  const booked = await place(await profile('second', B));
  independentDeviceCapacity.mockReset().mockResolvedValue(false);
  await expect(begin(booked)).rejects.toMatchObject({ statusCode: 409 });
  expect(independentDeviceCapacity).toHaveBeenCalled();
  expect(await queue.get(booked.id)).toMatchObject({
    state: 'reserved', revision: booked.revision, reservation: booked.reservation, dispatchId: null
  });
  independentDeviceCapacity.mockResolvedValue(true);
  await expect(begin(booked)).resolves.toMatchObject({ state: 'dispatching', id: booked.id });
});

test('a previous whole-machine placement remains exclusive for both placement and direct reservations', async () => {
  const first = await place(await profile('first', A));
  // Recreate the persisted shape from before the sharing field existed.
  await Queue.updateOne({ _id: 'heavy-work', 'jobs.id': first.id }, { $unset: { 'jobs.$.reservation.sharing': 1 } });
  const legacy = await queue.get(first.id);
  expect(legacy.reservation.when).toBe('at');
  expect(legacy.reservation).not.toHaveProperty('sharing');
  const second = await profile('second', B);
  await expect(queue.preview(second.id, { when: 'asap' })).resolves.toMatchObject({ start: first.reservation.end });
  await expect(place(second)).rejects.toMatchObject(conflict);
  await expect(reserve(second)).rejects.toMatchObject(conflict);
});

test.each([
  ['physical alias', A, ALIAS],
  ['unmapped candidate', A, UNMAPPED],
  ['unmapped occupant', UNMAPPED, B]
])('positive capacity cannot clear a conflict with a %s', async (_label, occupied, candidate) => {
  await running(await place(await profile('first', occupied)));
  const second = await profile('second', candidate);
  await expect(queue.preview(second.id, { when: 'asap' })).rejects.toMatchObject(conflict);
  await expect(place(second)).rejects.toMatchObject(conflict);
});

test('an uncertain dispatch on an independent device fences the machine for placement', async () => {
  const first = await begin(await place(await profile('first', A)));
  await queue.record(first.id, { dispatchId: first.dispatchId, state: 'uncertain', reason: 'lost receipt' }, 'test');
  const second = await profile('second', B);
  await expect(queue.preview(second.id, { when: 'asap' })).rejects.toMatchObject(conflict);
  await expect(place(second)).rejects.toMatchObject(conflict);
});

test('a topology change invalidates placement and dispatch even with free capacity', async () => {
  const first = await place(await profile('first', A));
  const second = await profile('second', B);
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([{ id: 'merged', endpoints: [A, B] }]);
  const changed = { code: 'HEAVY_QUEUE_TOPOLOGY_CHANGED', statusCode: 409 };
  await expect(queue.preview(second.id, { when: 'asap' })).rejects.toMatchObject(changed);
  await expect(place(second)).rejects.toMatchObject(changed);
  await expect(begin(first)).rejects.toMatchObject(changed);
});

test('two direct reservations retain their endpoint and physical resource contract', async () => {
  independentDeviceCapacity.mockResolvedValue(false);
  const first = await running(await reserve(await profile('first', A)));
  const second = await reserve(await profile('second', B));
  expect(first.reservation).not.toHaveProperty('when');
  expect(second.reservation).not.toHaveProperty('when');
  await expect(begin(second)).resolves.toMatchObject({ state: 'dispatching' });
  await expect(reserve(await profile('alias', ALIAS))).rejects.toMatchObject(conflict);
});

test('a later reservation on a third device does not invalidate an earlier pair', async () => {
  const third = 'http://10.0.0.5:11439';
  const devices = JSON.parse(process.env.AGENTX_RUNTIME_RESOURCES_JSON);
  devices.push({ id: 'third', endpoints: [third] });
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify(devices);
  const first = await place(await profile('first', A));
  const second = await place(await profile('second', B));
  const last = await profile('third', third);
  await expect(place(last)).rejects.toMatchObject(conflict);
  await place(last, { when: 'at', at: new Date(Date.now() + 3 * 3600000).toISOString() });
  await expect(begin(first)).resolves.toMatchObject({ state: 'dispatching' });
  await expect(begin(second)).resolves.toMatchObject({ state: 'dispatching' });
});
