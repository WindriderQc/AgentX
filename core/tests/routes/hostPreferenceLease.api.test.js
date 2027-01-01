'use strict';

// The routes, the maintenance lease, inference admission and the host
// preference writes all run for real in the suite's private Mongo database.
// Only the Ollama transport is simulated.
const target = 'http://update-target.test:11434';
const other = 'http://other-host.test:11434';
const third = 'http://third-host.test:11434';
// The routes accept only a host of the configured allowlist.
process.env.OLLAMA_HOST = target;

jest.mock('../../src/services/buddyEvents', () => ({ emit: jest.fn() }));
jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const { startTestHttpHarness } = require('../helpers/testHttpServer');
const HostPreference = require('../../models/HostPreference');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');

const path = (suffix = '') => `/api/nerve-center/host-preferences/${encodeURIComponent(target)}${suffix}`;
const infer = (host, requestId) => runtime.acquireInference({
  host, requestId, principal: 'test-client', model: 'model-a'
});
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const lastReceipt = async () => (await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean())
  .releaseReceipts.at(-1);
const stored = () => HostPreference.findOne({ hostUrl: target }).lean();
const lostWrite = () => jest.spyOn(HostPreference, 'findOneAndUpdate').mockReturnValue({
  lean: async () => { throw new Error('connection closed before the write was acknowledged'); }
});

const app = express();
app.use(express.json());
app.use('/api/nerve-center', require('../../routes/nerve-center-host-preferences'));

describe('host preference update and reload hold a lease on their own host', () => {
  const previousResources = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  const originalFetch = global.fetch;
  let http;
  const update = body => http.request.put(path()).send(body);
  const reload = () => http.request.post(path('/reload')).send({});
  const host = fields => HostPreference.create({
    hostUrl: target, hostKey: 'primary', pinnedModels: [{ model: 'model-a' }], maxConcurrentModels: 1,
    loadedModel: null, loadedModels: [], status: 'idle', ...fields
  });
  async function expectQuarantineOnTargetOnly() {
    expect(await lease()).toMatchObject({
      state: 'UNKNOWN', scope: 'host', hosts: [target], resourceIds: ['target'],
      unknownReason: 'connection closed before the write was acknowledged'
    });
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

  test.each([
    ['a duplicate pin', { pinnedModels: [{ model: 'model-b' }, { model: 'model-b' }] }, 'HOST_PIN_INVALID'],
    ['pins that are not a list', { pinnedModels: 'model-b' }, 'HOST_PIN_INVALID'],
    ['resident slots below one', { maxConcurrentModels: 0 }, 'HOST_PIN_INVALID'],
    ['fewer resident slots than pins', { pinnedModels: [{ model: 'model-a' }, { model: 'model-b' }], maxConcurrentModels: 1 },
      'HOST_PIN_CAPACITY']
  ])('an update refused for %s writes nothing, releases the lease and leaves every host admitted', async (_label, body, code) => {
    await host();
    const before = await stored();
    const write = jest.spyOn(HostPreference, 'findOneAndUpdate');

    const response = await update(body);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe(code);
    expect(write).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({
      coordinationKind: 'maintenance', released: true, scope: 'host', hosts: [target],
      requestId: expect.stringMatching(/^host-preference-update:/)
    });
    for (const url of [target, other, third]) {
      expect(await infer(url, `after-refusal-${url}`)).toMatchObject({ acquired: true });
    }
  });

  test('an update whose write outcome is lost quarantines its own host only', async () => {
    await host();
    lostWrite();

    const response = await update({ displayName: 'Target host' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PREFERENCE_UPDATE_FAILED');
    await expectQuarantineOnTargetOnly();
  });

  // Only the pin validation is known to precede the write. A refusal raised
  // inside the write call is not attested, even when nothing was stored.
  test('an update refused by the schema inside the write call stays quarantined on its own host', async () => {
    await host();
    const before = await stored();

    const response = await update({ vramTotalMiB: -1 });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PREFERENCE_UPDATE_FAILED');
    expect(await stored()).toEqual(before);
    expect(await lease()).toMatchObject({ state: 'UNKNOWN', scope: 'host', hosts: [target] });
    expect(await infer(target, 'quarantined')).toMatchObject({ acquired: false, recoveryRequired: true });
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
  });

  test('an update succeeds on its host while another host is serving', async () => {
    await host();
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });

    const response = await update({ displayName: 'Target host', pinnedModels: [{ model: 'model-a' }, { model: 'model-b' }] });

    expect(response.status).toBe(200);
    expect(await stored()).toMatchObject({
      displayName: 'Target host', maxConcurrentModels: 2,
      pinnedModels: [expect.objectContaining({ model: 'model-a' }), expect.objectContaining({ model: 'model-b' })]
    });
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({ released: true, scope: 'host', hosts: [target] });
    expect(await infer(other, 'still-serving')).toMatchObject({ acquired: true });
  });

  test('an update is still refused before dispatch while its own host is serving', async () => {
    await host();
    const before = await stored();
    expect(await infer(target, 'busy')).toMatchObject({ acquired: true });

    const response = await update({ displayName: 'Target host' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RUNTIME_MUTATION_LEASE_DENIED');
    expect(await lease()).toBeNull();
    expect(await stored()).toEqual(before);
  });

  test('a reload fences its own host while the other hosts keep serving', async () => {
    await host();
    // The lease no longer waits for the other hosts to be idle.
    expect(await infer(other, 'already-running')).toMatchObject({ acquired: true });
    let during = null;
    global.fetch.mockImplementation(async url => {
      if (url === `${target}/api/ps`) return { ok: true, status: 200, json: async () => ({ models: [] }) };
      during = {
        url,
        lease: await lease(),
        target: await infer(target, 'during-reload-target'),
        other: await infer(other, 'during-reload-other'),
        third: await infer(third, 'during-reload-third')
      };
      return { ok: true, status: 200, text: async () => '{"done":true}' };
    });

    const response = await reload();

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([expect.objectContaining({ host: target, model: 'model-a', status: 'ok' })]);
    expect(during).toMatchObject({
      url: `${target}/api/generate`,
      lease: { state: 'ACTIVE', scope: 'host', hosts: [target], resourceIds: ['target'] },
      target: { acquired: false, failure: { cause: 'maintenance_active' } },
      other: { acquired: true },
      third: { acquired: true }
    });
    expect(await stored()).toMatchObject({ loadedModel: 'model-a', status: 'ready' });
    expect(await lease()).toBeNull();
    expect(await lastReceipt()).toMatchObject({
      released: true, scope: 'host', hosts: [target], requestId: expect.stringMatching(/^host-pin-reload:/)
    });
    expect(await infer(target, 'after-reload')).toMatchObject({ acquired: true });
  });

  test('a reload whose write outcome is lost quarantines its own host only', async () => {
    await host();
    global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ models: [] }) });
    lostWrite();

    const response = await reload();

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('HOST_PIN_RELOAD_FAILED');
    await expectQuarantineOnTargetOnly();
  });
});
