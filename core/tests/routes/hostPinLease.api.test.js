'use strict';

// The routes, the maintenance lease, inference admission and the host
// preference writes all run for real in the suite's private Mongo database.
// Only the Ollama transport is simulated.
process.env.PIN_RESTORE_VERIFY_TIMEOUT_MS = '1000';

jest.mock('../../src/services/buddyEvents', () => ({ emit: jest.fn() }));
jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/services/laneObservabilityService', () => ({
  ...jest.requireActual('../../src/services/laneObservabilityService'),
  observePinRestoreFailure: jest.fn()
}));

const express = require('express');
const { startTestHttpHarness } = require('../helpers/testHttpServer');
const HostPreference = require('../../models/HostPreference');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');

const target = 'http://pin-target.test:11434';
const other = 'http://other-host.test:11434';
const third = 'http://third-host.test:11434';
const route = suffix => `/api/nerve-center/host-preferences/${encodeURIComponent(target)}/${suffix}`;
const infer = (host, requestId) => runtime.acquireInference({
  host, requestId, principal: 'test-client', model: 'model-a'
});
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const lastReceipt = async () => (await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean())
  .releaseReceipts.at(-1);
const stored = () => HostPreference.findOne({ hostUrl: target }).lean();
const pins = async () => (await stored()).pinnedModels.map(pin => pin.model);

const app = express();
app.use(express.json());
app.use('/api/nerve-center', require('../../routes/nerve-center-host-pins')(req => decodeURIComponent(req.params.hostUrl)));

describe('pin changes and restore hold a lease on their own host', () => {
  const previousResources = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  const originalFetch = global.fetch;
  let http;
  // The target's Ollama: /api/ps lists what /api/generate loaded or unloaded.
  let ollama;
  const send = (verb, suffix, body = {}) => http.request[verb](route(suffix)).send(body);
  const host = fields => HostPreference.create({
    hostUrl: target, hostKey: 'target', pinnedModels: [{ model: 'model-a' }], maxConcurrentModels: 1,
    loadedModel: 'model-a', loadedModels: ['model-a'], status: 'ready', ...fields
  });
  const lostWrite = () => jest.spyOn(HostPreference, 'findOneAndUpdate').mockReturnValue({
    lean: async () => { throw new Error('connection closed before the write was acknowledged'); }
  });
  // What the runtime admits at the first Ollama request of the operation.
  const observeFirstRequest = () => {
    ollama.probe = async url => ({
      url,
      lease: await lease(),
      target: await infer(target, 'during-target'),
      other: await infer(other, 'during-other'),
      third: await infer(third, 'during-third')
    });
  };
  const fencedTargetOnly = {
    lease: { state: 'ACTIVE', scope: 'host', hosts: [target], resourceIds: ['target'] },
    target: { acquired: false, failure: { cause: 'maintenance_active' } },
    other: { acquired: true },
    third: { acquired: true }
  };
  async function expectReleased(action) {
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({
      coordinationKind: 'maintenance', released: true, scope: 'host', hosts: [target],
      requestId: expect.stringMatching(new RegExp(`^${action}:`))
    });
  }
  async function expectQuarantineOnTargetOnly() {
    expect(await lease()).toMatchObject({ state: 'UNKNOWN', scope: 'host', hosts: [target], resourceIds: ['target'] });
    expect(await infer(target, 'quarantined')).toMatchObject({ acquired: false, recoveryRequired: true });
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
    expect(await infer(third, 'unrelated-too')).toMatchObject({ acquired: true });
  }

  beforeAll(async () => { http = await startTestHttpHarness(app, { transport: process.platform === 'win32' ? 'pipe' : 'tcp' }); });
  afterAll(async () => { await http.close(); });
  beforeEach(async () => {
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
      { id: 'target', endpoints: [target] }, { id: 'other', endpoints: [other] }, { id: 'third', endpoints: [third] }
    ]);
    ollama = { loaded: ['model-a'], unloadable: [], requests: [], probe: null, during: null };
    global.fetch = jest.fn(async (url, init = {}) => {
      ollama.requests.push(url);
      if (ollama.probe && !ollama.during) {
        ollama.during = {};
        ollama.during = await ollama.probe(url);
      }
      if (url === `${target}/api/ps`) {
        return { ok: true, status: 200, json: async () => ({ models: ollama.loaded.map(name => ({ name })) }) };
      }
      const { model, keep_alive: keepAlive } = JSON.parse(init.body);
      if (keepAlive === 0) {
        ollama.loaded = ollama.loaded.filter(name => name !== model);
      } else if (ollama.unloadable.includes(model)) {
        return { ok: false, status: 500, text: async () => '{"error":"model failed to load"}' };
      } else if (!ollama.loaded.includes(model)) {
        ollama.loaded.push(model);
      }
      return { ok: true, status: 200, text: async () => '{"done":true}' };
    });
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

  test.each([
    ['adding a pin', 'post', { model: 'model-b' }, 'host-pin-add', ['model-a', 'model-b']],
    ['setting the first pin', 'put', { model: 'model-b' }, 'host-pin-set', ['model-b', 'model-a']],
    ['updating a pin', 'patch', { model: 'model-a', keepAlive: 600 }, 'host-pin-update', ['model-a']]
  ])('%s fences its own host while the other hosts keep serving', async (_name, verb, body, action, expectedPins) => {
    await host();
    // The lease no longer waits for the other hosts to be idle.
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });
    observeFirstRequest();

    const response = await send(verb, 'pin', body);

    expect(response.status).toBe(200);
    expect(ollama.during).toMatchObject(fencedTargetOnly);
    expect(await pins()).toEqual(expectedPins);
    expect(await stored()).toMatchObject({ status: 'ready', maxConcurrentModels: expectedPins.length });
    expect(ollama.loaded).toEqual(expect.arrayContaining(expectedPins));
    await expectReleased(action);
    expect(await infer(target, 'after-change')).toMatchObject({ acquired: true });
  });

  test('removing one pin succeeds on its host while another host is serving', async () => {
    await host({ pinnedModels: [{ model: 'model-a' }, { model: 'model-b' }], maxConcurrentModels: 2 });
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });

    const response = await send('delete', 'pin', { model: 'model-b' });

    expect(response.status).toBe(200);
    expect(await pins()).toEqual(['model-a']);
    expect(ollama.requests).toEqual([]);
    await expectReleased('host-pin-remove');
    expect(await infer(other, 'still-serving')).toMatchObject({ acquired: true });
  });

  test.each([
    ['a pin change', 'pin'],
    ['a restore', 'restore']
  ])('%s is still refused before dispatch while its own host is serving', async (_name, suffix) => {
    await host({ loadedModel: null, loadedModels: [], status: 'idle' });
    ollama.loaded = [];
    expect(await infer(target, 'busy')).toMatchObject({ acquired: true });

    const response = await send('post', suffix, { model: 'model-b' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RUNTIME_MUTATION_LEASE_DENIED');
    expect(ollama.requests).toEqual([]);
    expect(await lease()).toBeNull();
    expect(await stored()).toMatchObject({ status: 'idle', maxConcurrentModels: 1 });
    expect(await pins()).toEqual(['model-a']);
  });

  test.each([
    ['an invalid pin', 'post', 'pin', { model: 'model-b', keepAlive: -5 }, 400, 'HOST_PIN_INVALID', 'host-pin-add'],
    ['a model that is not pinned', 'patch', 'pin', { model: 'model-z', keepAlive: 600 }, 404, 'HOST_PIN_NOT_FOUND', 'host-pin-update'],
    ['a context decision made on a stale pin', 'post', 'pin/context',
      { model: 'model-a', contextSize: 8192, expectedContextSize: 4096, operatorDecision: 'apply' },
      409, 'HOST_PIN_CONTEXT_STALE', 'host-pin-context']
  ])('%s is refused without a write, releases the lease and leaves every host admitted', async (
    _name, verb, suffix, body, status, code, action
  ) => {
    await host();
    const before = await stored();

    const response = await send(verb, suffix, body);

    expect(response.status).toBe(status);
    expect(response.body.code).toBe(code);
    expect(ollama.requests).toEqual([]);
    expect(await stored()).toEqual(before);
    await expectReleased(action);
    for (const url of [target, other, third]) {
      expect(await infer(url, `after-refusal-${url}`)).toMatchObject({ acquired: true });
    }
  });

  test('a pin change whose write outcome is lost quarantines its own host only', async () => {
    await host();
    lostWrite();

    const response = await send('post', 'pin', { model: 'model-b' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PIN_UPDATE_FAILED');
    expect(ollama.requests).toEqual([]);
    await expectQuarantineOnTargetOnly();
    expect((await lease()).unknownReason).toBe('connection closed before the write was acknowledged');
  });

  test('a pin that cannot load is rolled back to verified pins and releases the lease', async () => {
    await host();
    ollama.unloadable = ['model-b'];
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });

    const response = await send('post', 'pin', { model: 'model-b' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('HOST_PIN_RESTORE_FAILED');
    expect(response.body.message).toContain('previous pins restored');
    expect(await pins()).toEqual(['model-a']);
    expect(await stored()).toMatchObject({ status: 'ready', loadedModel: 'model-a', maxConcurrentModels: 1 });
    await expectReleased('host-pin-add');
    expect(await infer(target, 'after-rollback')).toMatchObject({ acquired: true });
  });

  test('a failed pin whose rollback cannot be verified stays quarantined on its own host', async () => {
    await host();
    // The failed load also took the resident down, and it does not come back.
    ollama.unloadable = ['model-a', 'model-b'];
    ollama.loaded = [];

    const response = await send('post', 'pin', { model: 'model-b' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('HOST_PIN_RESTORE_FAILED');
    expect(response.body.message).toContain('runtime restoration unverified');
    expect(await pins()).toEqual(['model-a']);
    await expectQuarantineOnTargetOnly();
  });

  test('a restore fences its own host while the other hosts keep serving', async () => {
    await host({ loadedModel: null, loadedModels: [], status: 'idle' });
    ollama.loaded = [];
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });
    observeFirstRequest();

    const response = await send('post', 'restore');

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ host: target, status: 'ready', verified: true, pinnedModels: ['model-a'] });
    expect(ollama.during).toMatchObject(fencedTargetOnly);
    expect(ollama.requests).toContain(`${target}/api/generate`);
    expect(await stored()).toMatchObject({ loadedModel: 'model-a', status: 'ready' });
    await expectReleased('host-pin-restore');
    expect(await infer(target, 'after-restore')).toMatchObject({ acquired: true });
  });

  test('a restore with no pin to restore is refused and releases the lease', async () => {
    await host({ pinnedModels: [], loadedModel: null, loadedModels: [], status: 'idle' });

    const response = await send('post', 'restore');

    expect(response.status).toBe(400);
    expect(response.body.message).toBe('No pinned model configured');
    expect(ollama.requests).toEqual([]);
    await expectReleased('host-pin-restore');
  });

  test('a restore whose write outcome is lost quarantines its own host only', async () => {
    await host({ loadedModel: null, loadedModels: [], status: 'idle' });
    ollama.loaded = [];
    lostWrite();

    const response = await send('post', 'restore');

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PIN_RESTORE_FAILED');
    await expectQuarantineOnTargetOnly();
  });
});
