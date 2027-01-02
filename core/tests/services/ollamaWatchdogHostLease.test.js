'use strict';

// The watchdog, the maintenance lease and inference admission all run for real
// in the suite's private Mongo database. Only the Ollama transport is simulated.
process.env.WATCHDOG_MAX_CONSECUTIVE = '1';

const { Readable } = require('node:stream');

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/services/alertService', () => ({ evaluateEvent: jest.fn(async () => {}) }));
jest.mock('../../src/helpers/ollamaHostConfig', () => ({
  ...jest.requireActual('../../src/helpers/ollamaHostConfig'),
  getConfiguredHosts: jest.fn()
}));
jest.mock('../../src/helpers/peerVerifiedNodeFetchTransport', () => ({
  peerVerifiedNodeFetchTransport: async ({ fetchImpl, init, target }) => ({
    response: await fetchImpl(target, init),
    peerVerification: 'connect-time'
  })
}));

const HostPreference = require('../../models/HostPreference');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');
const hostGate = require('../../src/services/hostGate');
const hostPrefService = require('../../src/services/hostPreferenceService');
const { getConfiguredHosts } = require('../../src/helpers/ollamaHostConfig');
const watchdog = require('../../src/services/ollamaWatchdogService');

const jammed = { id: 'jammed', name: 'Jammed', url: 'http://jammed-host.test:11434' };
const other = { id: 'other', name: 'Other', url: 'http://other-host.test:11434' };
const third = { id: 'third', name: 'Third', url: 'http://third-host.test:11434' };
const hosts = [jammed, other, third];
// How Ollama reports a resident loaded with keep_alive -1: it is there to stay.
const STAYS = { context_length: 8192, expires_at: '2318-01-01T00:00:00Z' };

const infer = (host, requestId) => runtime.acquireInference({
  host: host.url, requestId, principal: 'test-client', model: 'model-a'
});
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const receipts = async () => (await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean())
  .releaseReceipts.filter(receipt => receipt.coordinationKind === 'maintenance');
const events = type => watchdog.getStats().history.filter(event => event.type === type);
const eachAlone = () => JSON.stringify(hosts.map(host => ({ id: host.id, endpoints: [host.url] })));

describe('the watchdog holds its lease on the host it repairs', () => {
  const previousResources = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
  // Each host's Ollama: /api/ps lists what /api/generate loaded or unloaded.
  let ollama;
  // What the runtime admits at the first Ollama request of one kind.
  const observed = async () => ({
    lease: await lease(),
    jammed: await infer(jammed, 'during-jammed'),
    other: await infer(other, 'during-other'),
    third: await infer(third, 'during-third')
  });
  const fencedJammedOnly = action => ({
    lease: { state: 'ACTIVE', scope: 'host', hosts: [jammed.url], resourceIds: ['jammed'],
      principal: 'core-watchdog', requestId: expect.stringMatching(new RegExp(`^${action}:`)) },
    jammed: { acquired: false, failure: { cause: 'maintenance_active' } },
    other: { acquired: true },
    third: { acquired: true }
  });
  async function expectReleased(...actions) {
    expect(await lease()).toBeNull();
    const last = (await receipts()).slice(-actions.length);
    expect(last).toHaveLength(actions.length);
    actions.forEach((action, index) => expect(last[index]).toMatchObject({
      released: true, scope: 'host', hosts: [jammed.url], requestId: expect.stringMatching(new RegExp(`^${action}:`))
    }));
  }
  async function expectQuarantineOnJammedOnly(action) {
    expect(await lease()).toMatchObject({ state: 'UNKNOWN', scope: 'host', hosts: [jammed.url],
      requestId: expect.stringMatching(new RegExp(`^${action}:`)) });
    expect(await infer(jammed, 'quarantined')).toMatchObject({ acquired: false, recoveryRequired: true });
    expect(await infer(other, 'unrelated')).toMatchObject({ acquired: true });
    expect(await infer(third, 'unrelated-too')).toMatchObject({ acquired: true });
  }
  async function quarantinedLease(options) {
    const held = await runtime.acquireMaintenance({ principal: 'core-watchdog', requestId: 'earlier-repair', ...options });
    expect(held).toMatchObject({ acquired: true });
    await runtime.markMaintenanceUnknown({ id: held.leaseId, generation: held.generation,
      principal: held.principal, reason: 'the repair did not verify' });
  }
  const pinned = restore => {
    jest.spyOn(hostPrefService, 'getPinStatus').mockResolvedValue({ pinnedModels: [{ model: 'model-a' }] });
    return jest.spyOn(hostPrefService, 'restorePinnedModels').mockImplementation(restore);
  };
  const reply = (url, status, body) => ({
    ok: status < 400, status, url, redirected: false, headers: { get: () => null },
    body: Readable.from([JSON.stringify(body)])
  });

  beforeEach(async () => {
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = eachAlone();
    await RuntimeCoordination.deleteMany({});
    await HostPreference.deleteMany({});
    hostGate._resetForTests();
    getConfiguredHosts.mockReturnValue(hosts);
    ollama = {
      [jammed.url]: { loaded: ['model-a'], probe: 200, unload: 200, reload: 200 },
      [other.url]: { loaded: [], probe: 200, unload: 200, reload: 200 },
      [third.url]: { loaded: [], probe: 200, unload: 200, reload: 200 },
      requests: [], observe: null, during: null
    };
    watchdog._setFetch(async (url, init = {}) => {
      const { origin, pathname } = new URL(url);
      const host = ollama[origin];
      if (pathname === '/api/ps') {
        return reply(url, 200, { models: host.loaded.map(name => ({ name, ...STAYS })) });
      }
      const body = JSON.parse(init.body);
      const kind = body.keep_alive === 0 ? 'unload' : body.prompt === 'warmup' ? 'reload' : 'probe';
      ollama.requests.push(`${kind} ${origin}`);
      if (ollama.observe === kind && !ollama.during) {
        ollama.during = {};
        ollama.during = await observed();
      }
      if (kind === 'probe' && !host.loaded.includes(body.model)) {
        return reply(url, 404, { error: 'model not found' });
      }
      if (host[kind] !== 200) return reply(url, host[kind], { error: 'the runner stopped' });
      if (kind === 'unload') host.loaded = host.loaded.filter(name => name !== body.model);
      if (kind === 'reload') host.loaded.push(body.model);
      return reply(url, 200, { done: true });
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await watchdog.stop();
  });
  afterAll(async () => {
    if (previousResources === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON;
    else process.env.AGENTX_RUNTIME_RESOURCES_JSON = previousResources;
    await RuntimeCoordination.deleteMany({});
    await HostPreference.deleteMany({});
  });

  describe('an unjam asked by the operator', () => {
    test('unloads and reloads its host while another host serves, which is refused only there', async () => {
      expect(await infer(other, 'serving')).toMatchObject({ acquired: true });
      ollama.observe = 'unload';

      const result = await watchdog.forceUnjam(jammed.url);

      expect(result).toMatchObject({ success: true, unloaded: ['model-a'], errors: [], quarantined: false });
      expect(ollama.during).toMatchObject(fencedJammedOnly('watchdog-unjam'));
      expect(ollama.requests).toEqual([`unload ${jammed.url}`, `reload ${jammed.url}`]);
      expect(events('reload_success')).toHaveLength(1);
      await expectReleased('watchdog-unjam', 'watchdog-restore');
    });

    test('keeps the other hosts serving while the model loads back', async () => {
      ollama.observe = 'reload';

      await watchdog.forceUnjam(jammed.url);

      expect(ollama.during).toMatchObject(fencedJammedOnly('watchdog-restore'));
      await expectReleased('watchdog-unjam', 'watchdog-restore');
    });

    test('restores a pinned host under the same host lease', async () => {
      let during = null;
      const restore = pinned(async (_hostUrl, { assertAuthorityActive }) => {
        assertAuthorityActive();
        during = await observed();
        return { status: 'ready', verified: true };
      });

      await watchdog.forceUnjam(jammed.url);

      expect(restore).toHaveBeenCalledWith(jammed.url, expect.any(Object));
      expect(during).toMatchObject(fencedJammedOnly('watchdog-pin-restore'));
      expect(ollama.requests).toEqual([`unload ${jammed.url}`]);
      await expectReleased('watchdog-unjam', 'watchdog-pin-restore');
    });

    test('is refused, before any unload, while its own host serves', async () => {
      expect(await infer(jammed, 'serving')).toMatchObject({ acquired: true });

      const result = await watchdog.forceUnjam(jammed.url);

      expect(result).toMatchObject({ success: false, unloaded: [] });
      expect(ollama.requests).toEqual([]);
      expect(await lease()).toBeNull();
    });

    test('an unload that does not verify quarantines that host only', async () => {
      ollama[jammed.url].unload = 500;

      const result = await watchdog.forceUnjam(jammed.url);

      expect(result).toMatchObject({ success: false, unloaded: [], errors: ['model-a: HTTP 500'], quarantined: true });
      expect(ollama.requests).toEqual([`unload ${jammed.url}`]);
      await expectQuarantineOnJammedOnly('watchdog-unjam');
    });

    test('a reload that fails quarantines that host only', async () => {
      ollama[jammed.url].reload = 500;

      await watchdog.forceUnjam(jammed.url);

      expect(events('reload_failed').at(-1)).toMatchObject({ hostUrl: jammed.url, model: 'model-a', error: 'HTTP 500' });
      await expectQuarantineOnJammedOnly('watchdog-restore');
    });

    test('a pin restore that does not verify quarantines that host only', async () => {
      pinned(async () => ({ status: 'error', error: 'the pinned model did not load' }));

      await watchdog.forceUnjam(jammed.url);

      expect(events('pin_restore_failed').at(-1)).toMatchObject({
        hostUrl: jammed.url, error: 'the pinned model did not load'
      });
      await expectQuarantineOnJammedOnly('watchdog-pin-restore');
    });
  });

  describe('a cycle the watchdog runs on its own', () => {
    test('unjams a jammed host while another host serves', async () => {
      ollama[jammed.url].probe = 500;
      expect(await infer(other, 'serving')).toMatchObject({ acquired: true });
      ollama.observe = 'unload';

      await watchdog.runNow();

      expect(events('jam_detected').at(-1)).toMatchObject({ hostUrl: jammed.url, origin: 'manual' });
      expect(events('unjam_success').at(-1)).toMatchObject({ hostUrl: jammed.url, unloaded: ['model-a'] });
      expect(ollama.during).toMatchObject(fencedJammedOnly('watchdog-unjam'));
      expect(ollama.requests).toEqual([`probe ${jammed.url}`, `unload ${jammed.url}`, `reload ${jammed.url}`]);
      await expectReleased('watchdog-unjam', 'watchdog-restore');
    });

    test('after a repair that did not verify, keeps only that host in recovery and still probes the others', async () => {
      await quarantinedLease({ scope: 'host', hosts: [jammed.url] });

      const stats = await watchdog.runNow();

      expect(stats.recoveryRequired).toEqual([
        { hostUrl: jammed.url, reason: 'maintenance_outcome_unknown', models: [] }
      ]);
      expect(ollama.requests).toEqual([`probe ${other.url}`, `probe ${third.url}`]);
    });

    test('keeps the other endpoint of the same device in recovery with it', async () => {
      process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
        { id: 'shared-device', endpoints: [jammed.url, third.url] }, { id: 'other', endpoints: [other.url] }
      ]);
      await quarantinedLease({ scope: 'host', hosts: [jammed.url] });

      const stats = await watchdog.runNow();

      expect(stats.recoveryRequired.map(row => row.hostUrl)).toEqual([jammed.url, third.url]);
      expect(ollama.requests).toEqual([`probe ${other.url}`]);
    });

    test('keeps every host in recovery under a quarantined lease that names no host', async () => {
      await quarantinedLease({ scope: 'runtime-deploy' });

      const stats = await watchdog.runNow();

      expect(stats.recoveryRequired.map(row => row.hostUrl)).toEqual(hosts.map(host => host.url));
      expect(ollama.requests).toEqual([]);
    });
  });
});
