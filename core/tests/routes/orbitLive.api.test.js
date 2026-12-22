'use strict';

const express = require('express');
const request = require('supertest');
const { createAgentXProfileGuard } = require('../../../shared/agentxRuntimeProfile');
const { allowedForFamilyDevice } = require('../../surfaces/household/family-device');
const { projectSnapshot } = require('../../src/services/operationsJobsService');
const { createAutomationsService } = require('../../src/services/automationsService');
const { createOrbitLiveState, projectOrbits } = require('../../src/services/orbitLiveState');
const { mount } = require('../../routes/operations-jobs');
const createRouter = require('../../routes/nerve-center-orbits-live');

const route = '/api/nerve-center/orbits/live';
const time = Date.parse('2030-05-01T12:00:00Z');
const iso = (delta = 0) => new Date(time + delta).toISOString();
const run = { jobId: 'audit', state: 'completed', startedAt: '2030-05-01T11:00:00.123456+00:00' };
const job = {
  id: 'audit', owner: 'operations', name: 'Vérification des copies', enabled: true,
  scope: 'host', hostId: 'test-node', cadenceSeconds: 3600, observed: true,
  lastRun: { startedAt: run.startedAt, result: 'success' }, nextRunAt: iso()
};
const source = { id: 'operations', available: true, observedAt: iso() };
function catalogue(overrides = {}) {
  return { contract: 'agentx.automations/v1', available: true, observedAt: iso(), sources: [source], jobs: [job], ...overrides };
}
function app(readCatalogue, { profile = 'full', familyDevice } = {}) {
  const server = express();
  server.use(createAgentXProfileGuard(profile));
  server.use((req, res, next) => { req.familyDevice = familyDevice; next(); });
  server.use('/api/nerve-center', createRouter({
    readCatalogue, now: () => time
  }));
  return request(server);
}

test('the owner receives only the dated, bounded scene contract with normalized UTC times', async () => {
  const response = await app(async () => catalogue()).get(route).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body).toEqual({ status: 'success', data: {
    contract: 'agentx.orbit-live/v1', generatedAt: iso(), expiresAt: iso(30000),
    satellites: [{
      id: 'operations:audit', name: job.name, scope: 'host', hostId: 'test-node', cadenceSeconds: 3600,
      lastRunAt: iso(-3600000 + 123), lastResult: 'success', observed: true, nextRunAt: iso()
    }]
  } });
});

test('the mounted route shares the automation catalogue without a mirror write or an execution entrance', async () => {
  const server = express();
  const now = Date.now();
  const external = { hostLabel: 'Remote', nativeId: 'private/path.timer', cadence: 'daily' };
  const snapshot = { available: true, observedAt: new Date(now).toISOString(), jobs: [
    { id: 'audit', name: 'Audit', enabled: true, hostLabel: 'Remote', lastRun: { ...run, startedAt: new Date(now - 1000).toISOString() },
      schedule: { type: 'interval', minutes: 60 } },
    { id: 'paused', enabled: false }
  ], declarations: [external] };
  const operations = {
    startObserver: jest.fn(), status: jest.fn(async () => snapshot), run: jest.fn(),
    peek: jest.fn(() => snapshot)
  };
  const readMirrors = jest.fn(() => [{ name: 'private', metadata: { scheduler: 'openclaw', originalJobId: 'old' } }]);
  const automations = createAutomationsService({
    operations, readMirrors, composition: () => ({ data: { nodes: [{ id: 'test-node', kind: 'host', name: 'Remote' }] } }),
    readScopes: () => ({ declarations: [{ ...external, cadenceSeconds: 86400, name: 'Audit', scope: 'fleet' }] }),
    readBackup: () => ({ enabled: true, lastAttemptAt: new Date(now - 10).toISOString(), lastStatus: 'success', normalEveryMs: 86400000 })
  });
  mount(server, { service: operations, automations });
  const response = await request(server).get(route).expect(200);
  expect(response.body.data.satellites).toMatchObject([
    { id: 'operations:audit', observed: true, lastResult: 'success', hostId: 'test-node', cadenceSeconds: 3600 },
    { id: expect.stringMatching(/^operations:declared_[a-f0-9]{24}$/), observed: false, lastResult: 'unknown', lastRunAt: null, scope: 'fleet', cadenceSeconds: 86400 },
    { id: 'core:backup', observed: false, lastRunAt: null, scope: 'fleet', cadenceSeconds: 86400 }
  ]);
  expect(response.text).not.toMatch(/private|openclaw|paused|nativeId|hostLabel/);
  await request(server).get(route).expect(200);
  expect(operations.peek).toHaveBeenCalledTimes(1);
  for (const call of [operations.status, operations.run, readMirrors]) expect(call).not.toHaveBeenCalled();
  const { body: { data } } = await request(server).get('/api/automations').expect(200);
  expect(data.archives).toHaveLength(1);
  expect(data.jobs).toHaveLength(4);
  expect(response.body.data.satellites).toEqual(data.jobs.filter(row => row.enabled).map(row => ({
    id: row.owner === 'operations' ? 'operations:' + row.id : row.id,
    name: row.name, scope: row.scope, hostId: row.hostId, cadenceSeconds: row.cadenceSeconds,
    observed: row.observed, lastResult: row.lastRun.result, lastRunAt: row.lastRun.startedAt, nextRunAt: row.nextRunAt
  })));
});

test('a reported missed occurrence survives the Operations bridge without inventing a start', async () => {
  const native = projectSnapshot({
    contract: 'agentx.operations/v1', revision: 1, observedAt: iso(), jobs: [
      { id: 'audit', enabled: true, kind: 'local-wrapper', lastRun: {
        jobId: 'audit', requestId: '12345678-1234-4234-8234-123456789012', trigger: 'scheduled', state: 'missed', dueAt: iso(-10000)
      } }
    ]
  });
  const service = createAutomationsService({ env: {}, now: () => time, operations: { peek: () => native }, readBackup: () => null });
  const response = await app(service.readOnly).get(route).expect(200);
  expect(response.body.data.satellites).toMatchObject([
    { id: 'operations:audit', observed: false, lastRunAt: null, lastResult: 'missed' }
  ]);
});

test('a fenced run with an uncertain outcome stays distinct from a job never observed', async () => {
  const native = projectSnapshot({
    contract: 'agentx.operations/v1', revision: 1, observedAt: iso(), jobs: [
      { id: 'relay', enabled: true, kind: 'local-wrapper', lastRun: {
        jobId: 'relay', requestId: '12345678-1234-4234-8234-123456789013', trigger: 'scheduled', state: 'unknown',
        code: 'NATIVE_OUTCOME_UNKNOWN', exitCode: 1, startedAt: iso(-3600000), finishedAt: iso(-3599000)
      } },
      { id: 'quiet', enabled: true, kind: 'local-wrapper' }
    ]
  });
  const service = createAutomationsService({ env: {}, now: () => time, operations: { peek: () => native }, readBackup: () => null });
  const response = await app(service.readOnly).get(route).expect(200);
  expect(response.body.data.satellites).toMatchObject([
    { id: 'operations:relay', observed: false, lastRunAt: null, lastResult: 'fenced' },
    { id: 'operations:quiet', observed: false, lastRunAt: null, lastResult: 'unknown' }
  ]);
});

test('unobserved, missed and malformed observations cannot light satellites or revive archived runtimes', () => {
  const jobs = [
    { ...job, owner: 'openclaw', id: 'openclaw:old' },
    { ...job, id: 'manual', observed: false },
    { ...job, id: 'miss', observed: false, lastRun: { result: 'missed', startedAt: null } },
    { ...job, id: 'bad', lastRun: { result: 'success', startedAt: iso(1000) }, hostId: 'private.example' }
  ];
  expect(projectOrbits(catalogue({ jobs }), time).satellites).toMatchObject([
    { observed: false, lastRunAt: null, lastResult: 'unknown' },
    { observed: false, lastRunAt: null, lastResult: 'missed' },
    { observed: false, lastRunAt: null, lastResult: 'unknown', hostId: null }
  ]);
});

test('source freshness bounds the response without confusing an old execution with a stale catalogue', () => {
  for (const patch of [{ available: false }, { stale: true }, { observedAt: null }, { observedAt: iso(100) }, { observedAt: iso(-120000) }]) {
    const value = projectOrbits(catalogue({ sources: [{ ...source, ...patch }] }), time);
    expect(value.satellites[0]).toMatchObject({ observed: false, lastRunAt: null, lastResult: 'unknown', nextRunAt: null });
  }
  const nearExpiry = catalogue({ sources: [{ ...source, observedAt: iso(-119000) }] });
  expect(projectOrbits(nearExpiry, time)).toMatchObject({ expiresAt: iso(1000), satellites: [{ observed: true }] });
  expect(() => projectOrbits(nearExpiry, time + 1000)).toThrow();
});

test('filters archives and disabled jobs, deduplicates IDs, caps at 64 and keeps private fields out', () => {
  const unsafe = ['https://private.invalid', '/private/file', 'C:\\private', 'ssh private', 'private@example.invalid', '192.0.2.1'];
  const jobs = [
    { ...job, id: 'disabled', enabled: false }, { ...job, id: 'archive', archived: true }, job, job,
    ...unsafe.map(id => ({ ...job, id })),
    ...Array.from({ length: 70 }, (_, n) => ({
      ...job, id: 'task-' + n, name: unsafe[n % unsafe.length], hostId: 'private.invalid',
      command: 'private-command', address: 'private-address', source: { label: 'private-source' }
    }))
  ];
  const result = projectOrbits(catalogue({ jobs }), time);
  expect(result.satellites).toHaveLength(64);
  expect(new Set(result.satellites.map(row => row.id)).size).toBe(64);
  expect(result.satellites.at(-1).id).toBe('operations:task-62');
  expect(JSON.stringify(result)).not.toMatch(/private|192\.0\.2|disabled|archive/);
});

test('cache hits never extend validity, failures stay private and an expired source cannot be replayed', async () => {
  let offset = 0;
  const readCatalogue = jest.fn(async () => catalogue());
  const read = createOrbitLiveState({ readCatalogue, now: () => time + offset });
  const initial = await read();
  offset = 4999;
  expect(await read()).toEqual(initial);
  expect(readCatalogue).toHaveBeenCalledTimes(1);
  offset = 30000;
  await expect(read()).rejects.toThrow();
  for (const patch of [{ contract: 'other' }, { available: false }, { jobs: null }, { observedAt: iso(1) },
    { observedAt: '2030-02-30T12:00:00Z' }, { observedAt: iso(-30000) }]) {
    await app(async () => catalogue(patch)).get(route).expect(503);
  }
  const failed = await app(async () => { throw Error('private-source'); }).get(route).expect(503);
  expect(failed.body.code).toBe('ORBIT_LIVE_UNAVAILABLE');
  expect(failed.text).not.toContain('private-source');
});

test('a late completion or a clock regression cannot replace a newer observation', async () => {
  const requests = [];
  let offset = 0;
  const read = createOrbitLiveState({ readCatalogue: () => new Promise(resolve => requests.push(resolve)),
    now: () => time + offset });
  const old = read();
  offset = 1;
  const current = read();
  requests[1](catalogue({ observedAt: iso(1) }));
  const accepted = await current;
  requests[0](catalogue({ observedAt: iso(1), jobs: [] }));
  await expect(old).rejects.toThrow(/order/);
  expect(await read()).toEqual(accepted);
  offset = 6000;
  const regressed = read();
  requests[2](catalogue());
  await expect(regressed).rejects.toThrow(/order/);
});

test('family pins, demo, client parameters and mutations cannot reach the catalogue', async () => {
  const read = jest.fn(async () => catalogue());
  expect(allowedForFamilyDevice({ path: route, method: 'GET', query: {} })).toBe(false);
  await app(read, { profile: 'demo' }).get(route).expect(404);
  await app(read, { familyDevice: {} }).get(route).expect(403);
  await app(read).get(route + '?refresh=1').expect(400);
  await app(read).post(route).expect(404);
  expect(read).not.toHaveBeenCalled();
  await app(read, { familyDevice: { unlockedUntil: time + 1000 } }).get(route).expect(200);
});
