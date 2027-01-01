'use strict';

// The routes, the maintenance lease, inference admission and the host
// preference writes all run for real in the suite's private Mongo database.
// Only the Ollama transport is simulated.
jest.mock('../../src/services/buddyEvents', () => ({ emit: jest.fn() }));
jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const { startTestHttpHarness } = require('../helpers/testHttpServer');
const HostPreference = require('../../models/HostPreference');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');

const target = 'http://swap-target.test:11434';
const other = 'http://other-host.test:11434';
const third = 'http://third-host.test:11434';
const route = suffix => `/api/nerve-center/host-preferences/${encodeURIComponent(target)}/${suffix}`;
const infer = (host, requestId) => runtime.acquireInference({
  host, requestId, principal: 'test-client', model: 'model-a'
});
const ollama = body => ({ ok: true, status: 200, text: async () => body });
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const lastReceipt = async () => (await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean())
  .releaseReceipts.at(-1);

const app = express();
app.use(express.json());
app.use('/api/nerve-center', require('../../routes/nerve-center-host-pins')(req => decodeURIComponent(req.params.hostUrl)));

describe('swap and clear pin hold a lease on their own host', () => {
  const previousResources = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  const originalFetch = global.fetch;
  let http;
  const swap = () => http.request.post(route('swap')).send({ model: 'model-b' });
  const clearPin = () => http.request.delete(route('pin')).set('X-AgentX-Confirm', `CLEAR HOST PIN ${target}`).send({});
  const host = fields => HostPreference.create({
    hostUrl: target, hostKey: 'target', pinnedModels: [], loadedModel: null, loadedModels: [], status: 'idle', ...fields
  });

  beforeAll(async () => { http = await startTestHttpHarness(app, { transport: process.platform === 'win32' ? 'pipe' : 'tcp' }); });
  afterAll(async () => { await http.close(); });
  beforeEach(async () => {
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
      { id: 'target', endpoints: [target] }, { id: 'other', endpoints: [other] }, { id: 'third', endpoints: [third] }
    ]);
    global.fetch = jest.fn();
    await RuntimeCoordination.deleteMany({});
    await HostPreference.deleteMany({});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    if (previousResources === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON;
    else process.env.AGENTX_RUNTIME_RESOURCES_JSON = previousResources;
    await RuntimeCoordination.deleteMany({});
    await HostPreference.deleteMany({});
  });

  test('a swap refused before any effect releases the lease and leaves every host admitted', async () => {
    await host({ status: 'swapping' });
    const write = jest.spyOn(HostPreference, 'findOneAndUpdate');

    const response = await swap();

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('HOST_MODEL_SWAP_IN_PROGRESS');
    expect(write).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({
      coordinationKind: 'maintenance', released: true, scope: 'host', hosts: [target],
      requestId: expect.stringMatching(/^host-model-swap:/)
    });
    for (const url of [target, other, third]) {
      expect(await infer(url, `after-refusal-${url}`)).toMatchObject({ acquired: true });
    }
  });

  test('a clear pin refused by its compare-and-set releases the lease and leaves every host admitted', async () => {
    await host({ pinnedModels: [{ model: 'model-a' }], status: 'ready' });
    // Every compare-and-set finds the pins changed by someone else: no write.
    jest.spyOn(HostPreference, 'findOneAndUpdate').mockReturnValue({ lean: async () => null });

    const response = await clearPin();

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('HOST_PIN_CONFLICT');
    expect((await HostPreference.findOne({ hostUrl: target }).lean()).pinnedModels).toHaveLength(1);
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({
      coordinationKind: 'maintenance', released: true, scope: 'host', hosts: [target],
      requestId: expect.stringMatching(/^host-pin-clear:/)
    });
    for (const url of [target, other, third]) {
      expect(await infer(url, `after-refusal-${url}`)).toMatchObject({ acquired: true });
    }
  });

  test('a swap that fails after its first effect stays quarantined, on its own host only', async () => {
    await host({ loadedModel: 'model-a', loadedModels: ['model-a'], status: 'ready' });
    global.fetch
      .mockResolvedValueOnce(ollama('{"done":true}'))
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => '{"error":"model not found"}' });

    const response = await swap();

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_MODEL_SWAP_UNVERIFIED');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(await lease()).toMatchObject({ state: 'UNKNOWN', scope: 'host', hosts: [target], resourceIds: ['target'] });
    expect(await infer(target, 'quarantined')).toMatchObject({ acquired: false, recoveryRequired: true });
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
    expect(await infer(third, 'unrelated-too')).toMatchObject({ acquired: true });

    // No replacement is dispatched while the first outcome is unresolved.
    const retry = await swap();
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('RUNTIME_MUTATION_LEASE_DENIED');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('a swap in progress fences its own host while another host keeps serving', async () => {
    await host({ status: 'ready' });
    // The lease no longer waits for the other hosts to be idle.
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });
    global.fetch.mockImplementationOnce(async url => {
      expect(url).toBe(`${target}/api/generate`);
      expect(await lease()).toMatchObject({ state: 'ACTIVE', scope: 'host', hosts: [target], resourceIds: ['target'] });
      expect(await infer(target, 'during-swap-target')).toMatchObject({ acquired: false, failure: { cause: 'maintenance_active' } });
      expect(await infer(other, 'during-swap-other')).toMatchObject({ acquired: true });
      expect(await infer(third, 'during-swap-third')).toMatchObject({ acquired: true });
      return ollama('{"done":true}');
    });

    const response = await swap();

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ host: target, model: 'model-b', status: 'ready' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await lease()).toBeNull();
    expect(await infer(target, 'after-swap')).toMatchObject({ acquired: true });
  });

  test('a swap is still refused before dispatch while its own host is serving', async () => {
    await host({ status: 'ready' });
    expect(await infer(target, 'busy')).toMatchObject({ acquired: true });

    const response = await swap();

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RUNTIME_MUTATION_LEASE_DENIED');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await lease()).toBeNull();
    expect((await HostPreference.findOne({ hostUrl: target }).lean()).status).toBe('ready');
  });

  test('a clear pin succeeds on its host while another host is serving', async () => {
    await host({ pinnedModels: [{ model: 'model-a' }], status: 'ready' });
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });

    const response = await clearPin();

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ pinnedModels: [], status: 'idle' });
    expect((await HostPreference.findOne({ hostUrl: target }).lean()).pinnedModels).toHaveLength(0);
    expect(await lease()).toBeNull();
    expect(await infer(other, 'still-serving')).toMatchObject({ acquired: true });
  });

  test('a clear pin whose write outcome is lost quarantines its own host only', async () => {
    await host({ pinnedModels: [{ model: 'model-a' }], status: 'ready' });
    jest.spyOn(HostPreference, 'findOneAndUpdate').mockReturnValue({
      lean: async () => { throw new Error('connection closed before the write was acknowledged'); }
    });

    const response = await clearPin();

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PIN_CLEAR_FAILED');
    expect(await lease()).toMatchObject({
      state: 'UNKNOWN', scope: 'host', hosts: [target],
      unknownReason: 'connection closed before the write was acknowledged'
    });
    expect(await infer(target, 'quarantined')).toMatchObject({ acquired: false, recoveryRequired: true });
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
  });
});
