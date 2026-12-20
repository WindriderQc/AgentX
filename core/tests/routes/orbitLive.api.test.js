'use strict';

const express = require('express');
const request = require('supertest');
const { createAgentXProfileGuard } = require('../../../shared/agentxRuntimeProfile');
const { allowedForFamilyDevice } = require('../../surfaces/household/family-device');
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
  hostLabel: 'Test Node', schedule: { type: 'interval', minutes: 60 }, lastRun: run, nextRunAt: iso()
};
const host = { id: 'test-node', kind: 'host', name: 'Test Node' };
const source = { id: 'operations', available: true, observedAt: iso() };
function catalogue(overrides = {}) {
  return { contract: 'agentx.automations/v1', available: true, observedAt: iso(), sources: [source], jobs: [job], ...overrides };
}
function app(readCatalogue, { profile = 'full', familyDevice } = {}) {
  const server = express();
  server.use(createAgentXProfileGuard(profile));
  server.use((req, res, next) => { req.familyDevice = familyDevice; next(); });
  server.use('/api/nerve-center', createRouter({
    readCatalogue, composition: () => ({ data: { nodes: [host] } }), now: () => time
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
  const operations = {
    startObserver: jest.fn(), status: jest.fn(), run: jest.fn(),
    peek: jest.fn(() => ({ available: true, observedAt: new Date(now).toISOString(), jobs: [
      { ...job, lastRun: null, lastSuccessAt: new Date(now - 50).toISOString() }
    ] }))
  };
  const readMirrors = jest.fn();
  const automations = createAutomationsService({
    operations, readMirrors,
    readCron: async () => ({ generatedAt: new Date(now).toISOString(), cron: { available: true, jobs: [
      { id: 'sample', enabled: true, name: 'Sample', schedule: { kind: 'cron', expr: '0 * * * *' },
        lastRunAtMs: now - 3600000, lastRunStatus: 'error', payload: { argv: ['private-command'] } }
    ] } }),
    readBackup: () => ({ enabled: true, lastAttemptAt: new Date(now - 10).toISOString(), lastStatus: 'success', normalEveryMs: 86400000 })
  });
  mount(server, { service: operations, automations });
  const response = await request(server).get(route).expect(200);
  expect(response.body.data.satellites).toMatchObject([
    { id: 'operations:audit', observed: false, lastResult: 'unknown', lastRunAt: null },
    { id: 'openclaw:sample', observed: true, lastResult: 'failure', cadenceSeconds: 3600 },
    { id: 'core:backup', observed: false, lastRunAt: null, scope: 'fleet', cadenceSeconds: 86400 }
  ]);
  expect(response.text).not.toContain('private-command');
  await request(server).get(route).expect(200);
  expect(operations.peek).toHaveBeenCalledTimes(1);
  for (const call of [operations.status, operations.run, readMirrors]) expect(call).not.toHaveBeenCalled();
});

test('only verified starts count and scheduled observations never borrow a manual preview', () => {
  const cases = [
    { lastRun: null }, { observed: false }, { lastScheduledRun: null },
    ...['unknown', 'waiting-host', 'running', 'cancelled', 'accepted', 'skipped'].map(state => ({ lastRun: { ...run, state } })),
    ...[null, iso(1), '2030-02-30T00:00:00Z', '2030-05-01T10:00:00'].map(startedAt => ({ lastRun: { ...run, startedAt } })),
    { lastRun: { ...run, jobId: 'other' } }, { lastRun: { ...run, finishedAt: iso(-7200000) } },
    { lastRun: { ...run, metrics: { simulationOnly: true } } }, { lastRun: { ...run, metrics: { manualPreview: true } } }
  ];
  for (const patch of cases) {
    const { satellites } = projectOrbits(catalogue({ jobs: [{ ...job, ...patch }] }), [host], time);
    expect(satellites[0]).toMatchObject({ observed: false, lastRunAt: null, lastResult: 'unknown' });
  }
  const jobs = [
    { ...job, hostId: 'eco-node:test-node', lastScheduledRun: { ...run, state: 'failed' }, schedule: { type: 'weekly' } },
    { ...job, id: 'miss', lastRun: { state: 'missed' }, scope: 'fleet', schedule: { type: 'weekdays' } },
    { ...job, id: 'once', hostLabel: 'No match', lastRun: null, schedule: { type: 'once' }, nextRunAt: 'invalid' }
  ];
  expect(projectOrbits(catalogue({ jobs }), [host], time).satellites).toMatchObject([
    { hostId: 'test-node', scope: 'host', cadenceSeconds: 604800, observed: true, lastResult: 'failure' },
    { hostId: null, scope: 'fleet', cadenceSeconds: 86400, observed: false, lastRunAt: null, lastResult: 'missed' },
    { hostId: null, cadenceSeconds: null, nextRunAt: null, observed: false, lastResult: 'unknown' }
  ]);
});

test('host identities must match the composition and native cron keys cannot expose addresses', () => {
  const jobs = [
    { ...job, id: 'openclaw:private.invalid', owner: 'openclaw', name: 'private.invalid', lastRun: null },
    { ...job, id: 'other', hostId: 'eco-node:unmapped', scope: 'host', cadenceSeconds: 30, lastRun: null }
  ];
  const view = projectOrbits(catalogue({ jobs }), [host], time);
  expect(view.satellites[0].id).toMatch(/^openclaw:ref:[a-f0-9]{24}$/);
  expect(view.satellites[1]).toMatchObject({ hostId: null, scope: 'host', cadenceSeconds: 30 });
  expect(JSON.stringify(view)).not.toMatch(/private|unmapped/);
});

test('source freshness bounds the response without confusing an old execution with a stale catalogue', () => {
  for (const patch of [{ available: false }, { stale: true }, { observedAt: null }, { observedAt: iso(100) }, { observedAt: iso(-120000) }]) {
    const value = projectOrbits(catalogue({ sources: [{ ...source, ...patch }] }), [host], time);
    expect(value.satellites[0]).toMatchObject({ observed: false, lastRunAt: null, lastResult: 'unknown', nextRunAt: null });
  }
  const nearExpiry = catalogue({ sources: [{ ...source, observedAt: iso(-119000) }] });
  expect(projectOrbits(nearExpiry, [host], time)).toMatchObject({ expiresAt: iso(1000), satellites: [{ observed: true }] });
  expect(() => projectOrbits(nearExpiry, [host], time + 1000)).toThrow();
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
  const result = projectOrbits(catalogue({ jobs }), [host], time);
  expect(result.satellites).toHaveLength(64);
  expect(new Set(result.satellites.map(row => row.id)).size).toBe(64);
  expect(result.satellites.at(-1).id).toBe('operations:task-62');
  expect(JSON.stringify(result)).not.toMatch(/private|192\.0\.2|disabled|archive/);
});

test('cache hits never extend validity, failures stay private and an expired source cannot be replayed', async () => {
  let offset = 0;
  const readCatalogue = jest.fn(async () => catalogue());
  const read = createOrbitLiveState({ readCatalogue, now: () => time + offset, composition: () => null });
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
    now: () => time + offset, composition: () => null });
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
