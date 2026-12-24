'use strict';

// Exercise the actual maintenance, workload and inference CAS operations in
// the suite's private Mongo database. Only the Ollama transport is simulated.
jest.mock('node-fetch', () => jest.fn());

const fetch = require('node-fetch');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');
const { stopModel, startModel, pullModel, deleteModel } = require('../../src/services/ollamaModelOperations');

const target = 'http://cpu.test:11435';
const alias = 'http://cpu-alt.test:11434';
const gpu = 'http://gpu.test:11434';
const other = 'http://other.test:11434';
const principal = 'test-operator';
const denied = { code: 'RUNTIME_MUTATION_LEASE_DENIED', statusCode: 409 };
const stop = () => stopModel(target, 'temporary', { principal });
const workload = host => runtime.acquireWorkload({
  principal: 'benchmark-service', kind: 'benchmark', hosts: [host], requestId: 'batch', workloadId: 'batch'
});
const infer = (host, requestId, parent) => runtime.acquireInference({
  host, requestId, principal: parent?.principal || 'test-client', model: 'model-a',
  ...(parent && { workloadAdmissionId: parent.admissionId, workloadGeneration: parent.generation })
});
const maintenanceProof = lease => ({ id: lease.leaseId, generation: lease.generation, principal: lease.principal });

const previous = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
beforeEach(async () => {
  fetch.mockReset();
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
    { id: 'cpu', endpoints: [target, alias] },
    { id: 'gpu', endpoints: [gpu] },
    { id: 'other', endpoints: [other] }
  ]);
  await RuntimeCoordination.deleteMany({});
});

afterEach(async () => {
  if (previous === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  else process.env.AGENTX_RUNTIME_RESOURCES_JSON = previous;
  await RuntimeCoordination.deleteMany({});
});

test('stop leaves a GPU workload running and fences only the target device through terminal confirmation', async () => {
  const batch = await workload(gpu);
  expect(batch.acquired).toBe(true);
  expect(await infer(gpu, 'gpu-first', batch)).toMatchObject({ acquired: true });
  let lease;
  fetch.mockResolvedValueOnce({
    ok: true, status: 200,
    text: async () => {
      // The request has been sent but its terminal body has not arrived.
      lease = (await RuntimeCoordination.findById('runtime').lean()).maintenance;
      expect(lease).toMatchObject({ scope: 'host', hosts: [target], resourceIds: ['cpu'], principal, state: 'ACTIVE' });
      expect(await infer(target, 'same')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
      expect(await infer(alias, 'alias')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
      expect(await infer(gpu, 'gpu-next', batch)).toMatchObject({ acquired: true });
      expect(await infer(other, 'independent')).toMatchObject({ acquired: true });
      return '{"done":true}';
    }
  });
  await expect(stop()).resolves.toEqual({ action: 'stop', host: target, name: 'temporary' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(target + '/api/generate');
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    model: 'temporary', prompt: '', stream: false, keep_alive: 0
  });
  expect(await runtime.recoverRelease('maintenance', maintenanceProof(lease))).toMatchObject({
    recovered: true, released: true, scope: 'host', principal, hosts: [target], leaseId: lease.leaseId
  });
  expect(await runtime.listActive()).toMatchObject({
    maintenance: null, workloads: [{ admissionId: batch.admissionId, hosts: [gpu] }],
    inferences: [{ host: gpu, active: true }, { host: gpu, active: true }, { host: other, active: true }]
  });
  expect(await infer(alias, 'after-release')).toMatchObject({ acquired: true });
});

test('an unmapped CPU endpoint is independent of the GPU endpoint on the same machine', async () => {
  const accelerator = 'http://cpu.test:11434';
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([{ id: 'gpu', endpoints: [accelerator] }]);
  expect(await infer(accelerator, 'running')).toMatchObject({ acquired: true, resourceIds: ['gpu'] });
  fetch.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{"done":true}' });
  await expect(stop()).resolves.toMatchObject({ action: 'stop', host: target });
  expect(await runtime.listActive()).toMatchObject({
    maintenance: null, inferences: [{ host: accelerator, active: true }]
  });
});

test('an unresolved inference on a physical alias blocks stop and remains quarantined', async () => {
  const admission = await infer(alias, 'lost-inference');
  expect(await runtime.markInferenceUnknown({
    id: admission.admissionId, generation: admission.generation, principal: admission.principal, origin: 'caller-abort'
  })).toMatchObject({ quarantined: true });
  await expect(stop()).rejects.toMatchObject(denied);
  expect(fetch).not.toHaveBeenCalled();
  expect(await runtime.listActive()).toMatchObject({
    maintenance: null, inferences: [{ host: alias, quarantined: true }]
  });
});

test.each([
  ['workload', target, workload], ['workload', alias, workload],
  ['inference', target, infer], ['inference', alias, infer]
])('a prior %s on %s prevents dispatch', async (_kind, host, acquire) => {
  expect(await acquire(host, 'busy')).toMatchObject({ acquired: true });
  await expect(stop()).rejects.toMatchObject(denied);
  expect(fetch).not.toHaveBeenCalled();
  expect((await runtime.listActive()).maintenance).toBeNull();
});

test('a lost response quarantines the device and cannot be acknowledged as a release', async () => {
  const lost = new Error('transport lost after dispatch');
  fetch.mockRejectedValueOnce(lost);
  await expect(stop()).rejects.toBe(lost);
  const { maintenance } = await RuntimeCoordination.findById('runtime').lean();
  expect(maintenance).toMatchObject({ state: 'UNKNOWN', principal, scope: 'host', hosts: [target], resourceIds: ['cpu'] });
  expect(await runtime.release('maintenance', maintenanceProof(maintenance))).toMatchObject({
    released: false, recoveryRequired: true
  });
  expect(await infer(alias, 'pending')).toMatchObject({ acquired: false, recoveryRequired: true });
  expect(await infer(gpu, 'unrelated')).toMatchObject({ acquired: true });
  await expect(stop()).rejects.toMatchObject(denied);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('an invalid physical resource map refuses stop before transport', async () => {
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = 'invalid';
  await expect(stop()).rejects.toMatchObject(denied);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['start', () => startModel(target, 'temporary', '5m', { hostPreferenceService: { getByHost: async () => null } })],
  ['pull', () => pullModel(target, 'temporary')],
  ['delete', () => deleteModel(target, 'temporary')]
])('%s still requires global maintenance', async (_action, invoke) => {
  expect(await infer(gpu, 'busy')).toMatchObject({ acquired: true });
  await expect(invoke()).rejects.toMatchObject(denied);
  expect(fetch).not.toHaveBeenCalled();
});
