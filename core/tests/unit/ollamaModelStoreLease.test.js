'use strict';

// A pull or a delete on an endpoint whose model store the instance declares.
// Exercise the actual maintenance, workload and inference CAS operations in
// the suite's private Mongo database. Only the Ollama transport is simulated.
jest.mock('node-fetch', () => jest.fn());

const fetch = require('node-fetch');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');
const { pullModel, deleteModel, stopModel } = require('../../src/services/ollamaModelOperations');
const { modelStores, storeEndpoints } = require('../../src/services/ollamaModelStores');

// One machine: a GPU instance, a second URL for the same GPU, and a CPU
// instance that reads the GPU instance's store. The CPU instance is on no
// declared device, so only the store links it to the GPU instance.
const gpu = 'http://box.test:11434';
const gpuAlias = 'http://box-alt.test:11434';
const cpu = 'http://box.test:11435';
// Another machine with its own store, and an endpoint no store names.
const other = 'http://other.test:11434';
const stray = 'http://stray.test:11434';
const principal = 'test-operator';
const denied = { code: 'RUNTIME_MUTATION_LEASE_DENIED', statusCode: 409 };
const invalidStores = { code: 'ollama_model_store_configuration_invalid', statusCode: 409 };
const terminal = { pull: '{"status":"success"}', delete: '' };
const run = { pull: pullModel, delete: deleteModel };
const mutate = (action, host) => run[action](host, 'temporary', { principal });
const workload = host => runtime.acquireWorkload({
  principal: 'benchmark-service', kind: 'benchmark', hosts: [host], requestId: 'batch', workloadId: 'batch'
});
const infer = (host, requestId, parent) => runtime.acquireInference({
  host, requestId, principal: parent?.principal || 'test-client', model: 'model-a',
  ...(parent && { workloadAdmissionId: parent.admissionId, workloadGeneration: parent.generation })
});
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const proof = held => ({ id: held.leaseId, generation: held.generation, principal: held.principal });
const answers = body => ({ ok: true, status: 200, text: async () => body });

const saved = {
  resources: process.env.AGENTX_RUNTIME_RESOURCES_JSON,
  stores: process.env.AGENTX_OLLAMA_MODEL_STORES_JSON
};
const restore = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(async () => {
  fetch.mockReset();
  process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
    { id: 'gpu-a', endpoints: [gpu, gpuAlias] },
    { id: 'gpu-b', endpoints: [other] }
  ]);
  process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = JSON.stringify([
    { id: 'store-a', endpoints: [cpu, gpu] },
    { id: 'store-b', endpoints: [other] }
  ]);
  await RuntimeCoordination.deleteMany({});
});

afterEach(async () => {
  restore('AGENTX_RUNTIME_RESOURCES_JSON', saved.resources);
  restore('AGENTX_OLLAMA_MODEL_STORES_JSON', saved.stores);
  await RuntimeCoordination.deleteMany({});
});

describe.each(['pull', 'delete'])('%s on a declared model store', action => {
  test('needs only the endpoints of its store idle, and fences them and their devices through its terminal receipt', async () => {
    const batch = await workload(other);
    expect(await infer(other, 'first', batch)).toMatchObject({ acquired: true });
    let held;
    fetch.mockResolvedValueOnce({
      ok: true, status: 200,
      text: async () => {
        // The request has been sent but its terminal body has not arrived.
        held = await lease();
        expect(held).toMatchObject({
          scope: 'host', hosts: [gpu, cpu], resourceIds: ['gpu-a'], principal, state: 'ACTIVE'
        });
        for (const host of [gpu, cpu, gpuAlias]) {
          expect(await infer(host, `fenced-${host}`)).toMatchObject({
            acquired: false, failure: { cause: 'maintenance_active' }
          });
        }
        expect(await infer(other, 'next', batch)).toMatchObject({ acquired: true });
        expect(await infer(stray, 'independent')).toMatchObject({ acquired: true });
        return terminal[action];
      }
    });
    await expect(mutate(action, gpu)).resolves.toEqual({ action, host: gpu, name: 'temporary' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(`${gpu}/api/${action}`);
    expect(await runtime.recoverRelease('maintenance', proof(held))).toMatchObject({
      recovered: true, released: true, scope: 'host', hosts: [gpu, cpu], leaseId: held.leaseId
    });
    expect(await runtime.listActive()).toMatchObject({
      maintenance: null, workloads: [{ admissionId: batch.admissionId, hosts: [other] }]
    });
    expect(await infer(cpu, 'after-release')).toMatchObject({ acquired: true });
  });

  test('run from the CPU instance, it covers the GPU instance that reads the same store', async () => {
    fetch.mockResolvedValueOnce({
      ok: true, status: 200,
      text: async () => {
        expect(await lease()).toMatchObject({ scope: 'host', hosts: [gpu, cpu], resourceIds: ['gpu-a'] });
        expect(await infer(gpu, 'sharer')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
        return terminal[action];
      }
    });
    await expect(mutate(action, cpu)).resolves.toMatchObject({ host: cpu });
    expect(await lease()).toBeNull();
  });

  test.each([
    ['the target', gpu], ['the endpoint that shares its store', cpu], ['another endpoint of its device', gpuAlias]
  ])('work on %s prevents dispatch', async (_where, host) => {
    expect(await infer(host, 'busy')).toMatchObject({ acquired: true });
    await expect(mutate(action, gpu)).rejects.toMatchObject(denied);
    expect(fetch).not.toHaveBeenCalled();
    expect(await lease()).toBeNull();
  });

  test('an outcome that does not verify quarantines the endpoints of its store and leaves the other hosts serving', async () => {
    const lost = new Error('transport lost after dispatch');
    fetch.mockRejectedValueOnce(lost);
    await expect(mutate(action, gpu)).rejects.toBe(lost);
    const held = await lease();
    expect(held).toMatchObject({
      state: 'UNKNOWN', principal, scope: 'host', hosts: [gpu, cpu], resourceIds: ['gpu-a']
    });
    // The store may be half written: every endpoint that reads it stays
    // closed, the one on another device included.
    for (const host of [gpu, cpu, gpuAlias]) {
      expect(await infer(host, `doubt-${host}`)).toMatchObject({ acquired: false, recoveryRequired: true });
    }
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
    expect(await infer(stray, 'independent')).toMatchObject({ acquired: true });
    // The doubt holds until it is reconciled: no release by acknowledgement,
    // and no second mutation, on this store or on another.
    expect(await runtime.release('maintenance', proof(held))).toMatchObject({
      released: false, recoveryRequired: true
    });
    await expect(mutate(action, gpu)).rejects.toMatchObject(denied);
    await expect(mutate(action, other)).rejects.toMatchObject(denied);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a store with a single endpoint fences that endpoint and its device only', async () => {
    fetch.mockResolvedValueOnce({
      ok: true, status: 200,
      text: async () => {
        expect(await lease()).toMatchObject({ scope: 'host', hosts: [other], resourceIds: ['gpu-b'] });
        expect(await infer(other, 'same')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
        expect(await infer(gpu, 'elsewhere')).toMatchObject({ acquired: true });
        expect(await infer(cpu, 'elsewhere-cpu')).toMatchObject({ acquired: true });
        return terminal[action];
      }
    });
    await expect(mutate(action, other)).resolves.toMatchObject({ host: other });
  });

  test('on an endpoint no store names it still takes global maintenance', async () => {
    expect(await infer(other, 'busy')).toMatchObject({ acquired: true });
    await expect(mutate(action, stray)).rejects.toMatchObject(denied);
    expect(fetch).not.toHaveBeenCalled();

    await RuntimeCoordination.deleteMany({});
    fetch.mockResolvedValueOnce({
      ok: true, status: 200,
      text: async () => {
        const held = await lease();
        expect(held).toMatchObject({ state: 'ACTIVE', hosts: [] });
        expect(held.scope).not.toBe('host');
        expect(await infer(other, 'elsewhere')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
        return terminal[action];
      }
    });
    await expect(mutate(action, stray)).resolves.toMatchObject({ host: stray });
  });

  test('an unreadable store declaration refuses it before a lease and before transport', async () => {
    process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = 'invalid';
    await expect(mutate(action, gpu)).rejects.toMatchObject(invalidStores);
    expect(fetch).not.toHaveBeenCalled();
    expect(await lease()).toBeNull();
    expect(await infer(gpu, 'still-open')).toMatchObject({ acquired: true });
  });

  test('an invalid physical resource map refuses it before transport', async () => {
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = 'invalid';
    await expect(mutate(action, gpu)).rejects.toMatchObject(denied);
    expect(fetch).not.toHaveBeenCalled();
  });
});

test('an unload does not read the store declaration', async () => {
  process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = 'invalid';
  fetch.mockResolvedValueOnce(answers('{"done":true}'));
  await expect(stopModel(gpu, 'temporary', { principal })).resolves.toMatchObject({ action: 'stop', host: gpu });
});

describe('the model store declaration', () => {
  const declared = JSON.stringify([
    { id: 'store-b', endpoints: ['http://other.test:11434'] },
    { id: 'store-a', endpoints: ['http://box.test:11435', 'http://BOX.test:11434/'] }
  ]);

  test('names every endpoint of the store a host reads, whatever form its URL takes', () => {
    expect(storeEndpoints('http://box.test:11434', declared)).toEqual([gpu, cpu]);
    expect(storeEndpoints('http://Box.test:11435/', declared)).toEqual([gpu, cpu]);
    expect(storeEndpoints(other, declared)).toEqual([other]);
  });

  test('says nothing about an endpoint it does not name, or when it is unset', () => {
    expect(storeEndpoints(stray, declared)).toBeNull();
    expect(storeEndpoints(gpu, '')).toBeNull();
    expect(storeEndpoints(gpu, '[]')).toBeNull();
    delete process.env.AGENTX_OLLAMA_MODEL_STORES_JSON;
    expect(storeEndpoints(gpu)).toBeNull();
    expect(modelStores()).toEqual([]);
  });

  test('is reported with the active coordination, without its content', async () => {
    expect((await runtime.listActive()).modelStores)
      .toEqual({ configured: true, configurationValid: true, storeCount: 2 });
    delete process.env.AGENTX_OLLAMA_MODEL_STORES_JSON;
    expect((await runtime.listActive()).modelStores)
      .toEqual({ configured: false, configurationValid: true, storeCount: 0 });
    process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = 'invalid';
    expect((await runtime.listActive()).modelStores)
      .toEqual({ configured: true, configurationValid: false, storeCount: null });
  });

  test.each([
    ['not JSON', 'private-host-a'],
    ['not a list', '{"id":"store","endpoints":["http://private-host-a:11434"]}'],
    ['a row without endpoints', '[{"id":"store","endpoints":[]}]'],
    ['an unknown key', '[{"id":"store","endpoints":["http://private-host-a:11434"],"path":"/models"}]'],
    ['a repeated id', '[{"id":"store","endpoints":["http://private-host-a:11434"]},{"id":"store","endpoints":["http://private-host-b:11434"]}]'],
    ['an endpoint with a path', '[{"id":"store","endpoints":["http://private-host-a:11434/api"]}]'],
    ['an endpoint with credentials', '[{"id":"store","endpoints":["http://user:pass@private-host-a:11434"]}]'],
    ['an endpoint named in two stores',
      '[{"id":"one","endpoints":["http://private-host-a:11434"]},{"id":"two","endpoints":["http://PRIVATE-HOST-A:11434/"]}]']
  ])('refuses %s without echoing the inventory', (_case, raw) => {
    let thrown;
    try { modelStores(raw); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject(invalidStores);
    expect(thrown.message).toBe('Ollama model store configuration is invalid');
    expect(thrown.message).not.toMatch(/private-host/i);
  });
});
