'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutomationsService } = require('../../src/services/automationsService');
const { createOperationsService } = require('../../src/services/operationsJobsService');

const now = Date.parse('2030-05-01T12:00:00Z');
const iso = (delta = 0) => new Date(now + delta).toISOString();
const run = { jobId: 'usage', state: 'completed', startedAt: '2030-05-01T11:00:00.123456+00:00' };
const job = { id: 'usage', enabled: true, hostLabel: 'Test Node', schedule: { type: 'interval', minutes: 15 },
  lastRun: run, nextRunAt: iso(1000) };
const native = { available: true, revision: 4, observedAt: iso(), jobs: [job], history: [run], historyTotal: 1 };
const nodes = [
  { id: 'test-node', kind: 'host', name: 'Test Node' },
  { id: 'lab', kind: 'vm', name: 'VM' },
  { id: 'core', kind: 'service', name: 'Core', host: 'test-node' }
];
const external = { hostLabel: 'VM', nativeId: 'user:clock.timer', cadence: 'every two minutes' };
function fixture(extra = {}) {
  return createAutomationsService({
    env: {}, now: () => now, composition: () => ({ data: { nodes } }),
    operations: { status: () => native, peek: () => native },
    readBackup: () => ({ enabled: true, anchor: 'cron', cron: '0 3 * * *', timezone: 'UTC',
      lastStartedAt: iso(-2000), lastStatus: 'partial', nextRunAt: iso(60000) }),
    readMirrors: () => [], ...extra
  });
}

test('only retained definitions and declarations enter jobs, independent of name, inventory and retired runtime flags', async () => {
  const snapshot = { ...native,
    jobs: [{ ...job, name: 'Audit' }, job, { ...job, name: 'Audit', id: 'paused', enabled: false }],
    declarations: [external, external, { ...external, hostLabel: 'Test Node' }],
    inventory: { rows: [{ name: 'unrelated', enabled: true }] }
  };
  const readCron = jest.fn();
  const mirror = { name: 'Old projection', metadata: { scheduler: 'openclaw', originalJobId: 'one' } };
  const service = fixture({
    operations: { status: () => snapshot, peek: () => snapshot }, readCron,
    readMirrors: () => [mirror, mirror, { metadata: { scheduler: 'agentx-operations' } },
      { ...mirror, metadata: { ...mirror.metadata, originalJobId: 'two', mirrorState: 'absent-from-openclaw' } }],
    readScopes: () => ({ fleetOperations: ['paused', 'uninstalled'], declarations: [
      { ...external, name: 'Audit', cadenceSeconds: 120, scope: 'host' }, { ...external, nativeId: 'absent' }
    ] })
  });
  const data = await service.status();
  expect(data.sources.map(row => row.id)).toEqual(['operations', 'core']);
  expect(data.openclawRetired).toBe(true);
  expect(data.jobs).toMatchObject([
    { id: 'usage', scope: 'host', hostId: 'test-node', cadenceSeconds: 900, observed: true,
      lastRun: { startedAt: iso(-3600000 + 123), result: 'success' }, nextRunAt: iso(1000) },
    { id: 'paused', scope: 'fleet', hostId: null, enabled: false, nextRunAt: null },
    { declared: true, nativeId: external.nativeId, name: 'Audit', scope: 'host', hostId: 'lab', cadenceSeconds: 120,
      lastRun: { startedAt: null, result: 'unknown' }, nextRunAt: null, observed: false },
    { declared: true, scope: 'host', hostId: 'test-node', cadenceSeconds: null, observed: false },
    { id: 'core:backup', scope: 'host', hostId: 'test-node', cadenceSeconds: 86400, observed: true,
      lastRun: { startedAt: iso(-2000), result: 'failure' }, nextRunAt: iso(60000) }
  ]);
  expect(new Set(data.jobs.map(row => row.id)).size).toBe(5);
  expect(data.archives.map(row => row.id)).toEqual(['openclaw:one', 'openclaw:two']);
  expect(data.archives.every(row => row.archived && !row.enabled && !row.controlUrl)).toBe(true);
  const live = await service.readOnly();
  expect(live.jobs).toEqual(data.jobs);
  expect(live.archives).toBeUndefined();
  expect(readCron).not.toHaveBeenCalled();
});

test('scope metadata matches exact declarations and never supplies an obsolete cadence or creates a job', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-'));
  const file = path.join(root, 'config', 'automation-scopes.json');
  try {
    fs.mkdirSync(path.dirname(file));
    const service = fixture({ env: { AGENTX_INSTANCE_ROOT: root },
      operations: { peek: () => ({ ...native, declarations: [external] }) } });
    expect((await service.readOnly()).jobs[0].scope).toBe('host');
    const row = { ...external, name: 'Audit', cadenceSeconds: 120, scope: 'fleet' };
    const save = declarations => fs.writeFileSync(file, JSON.stringify({ version: 1, fleetOperations: ['usage'], declarations }));
    save([{ ...row, cadence: 'previous' }]);
    const view = await service.readOnly();
    expect(view.jobs[0]).toMatchObject({ scope: 'fleet', hostId: null });
    expect(view.jobs[1]).toMatchObject({ scope: 'fleet', hostId: null, cadenceSeconds: null });
    save([row]);
    expect((await service.readOnly()).jobs[1]).toMatchObject({ id: view.jobs[1].id, cadenceSeconds: 120 });
    save([row, row]);
    await expect(service.readOnly()).rejects.toThrow('Invalid automation scope metadata');
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('only confirmed native starts count, with a scheduled receipt preferred to a manual preview', async () => {
  const cases = [
    { lastRun: null }, { observed: false }, { lastScheduledRun: null },
    ...['waiting-host', 'running', 'cancelled', 'accepted', 'skipped'].map(state => ({ lastRun: { ...run, state } })),
    ...[null, iso(1), '2030-02-30T00:00:00Z', '2030-05-01T10:00:00'].map(startedAt => ({ lastRun: { ...run, startedAt } })),
    { lastRun: { ...run, jobId: 'other' } }, { lastRun: { ...run, finishedAt: iso(-7200000) } },
    { lastRun: { ...run, metrics: { simulationOnly: true } } }, { lastRun: { ...run, metrics: { manualPreview: true } } }
  ];
  for (const patch of cases) {
    const service = fixture({ operations: { peek: () => ({ ...native, jobs: [{ ...job, ...patch }] }) } });
    expect((await service.readOnly()).jobs[0]).toMatchObject({ observed: false, lastRun: { startedAt: null, result: 'unknown' } });
  }
  // An uncertain outcome confirms no start either, but it is fenced, not never observed.
  const fenced = fixture({ operations: { peek: () => ({ ...native, jobs: [{ ...job, lastRun: { ...run, state: 'unknown' } }] }) } });
  expect((await fenced.readOnly()).jobs[0]).toMatchObject({ observed: false, lastRun: { startedAt: null, result: 'fenced' } });
  const preview = { ...run, metrics: { manualPreview: true } };
  const jobs = [
    { ...job, hostId: 'eco-node:test-node', lastRun: preview, lastScheduledRun: { ...run, state: 'failed' }, schedule: { type: 'weekly' } },
    { ...job, id: 'miss', lastRun: { state: 'missed' }, scope: 'fleet', schedule: { type: 'weekdays' } },
    { ...job, id: 'once', hostLabel: 'No match', lastRun: null, schedule: { type: 'once' }, nextRunAt: 'invalid' },
    { ...job, id: 'other', hostId: 'eco-node:unmapped', scope: 'host', cadenceSeconds: 30, lastRun: null }
  ];
  const data = await fixture({ operations: { peek: () => ({ ...native, jobs }) },
    readBackup: () => ({ enabled: true, lastAttemptAt: iso(-5), lastStatus: 'success' }) }).readOnly();
  expect(data.jobs).toMatchObject([
    { hostId: 'test-node', scope: 'host', cadenceSeconds: 604800, observed: true, lastRun: { result: 'failure' }, lastNativeRun: preview },
    { hostId: null, scope: 'fleet', cadenceSeconds: 86400, observed: false, lastRun: { startedAt: null, result: 'missed' } },
    { hostId: null, scope: 'fleet', cadenceSeconds: null, nextRunAt: null, observed: false, lastRun: { result: 'unknown' } },
    { hostId: null, scope: 'host', cadenceSeconds: 30 },
    { id: 'core:backup', observed: false, lastRun: { startedAt: null, result: 'unknown' } }
  ]);
});

test('a lost or old supervisor read cannot refresh evidence, enable controls or replay a different history page', async () => {
  const status = jest.fn().mockResolvedValueOnce(native).mockRejectedValue(Error('private offline'));
  const service = fixture({ operations: { status, peek: () => ({ available: false }) } });
  await service.status();
  const data = await service.status({ offset: 50 });
  expect(data).toMatchObject({ operationsAvailable: false, revision: 4, history: [], available: true });
  expect(data.jobs[0]).toMatchObject({ id: 'usage', observed: false, stale: true, observedAt: iso(), nextRunAt: null });
  expect((await service.readOnly()).jobs[0]).toEqual(data.jobs[0]);
  expect(JSON.stringify(data)).not.toContain('private offline');
  for (const observedAt of [null, iso(1), iso(-120000)]) {
    const view = await fixture({ operations: { status: () => ({ ...native, observedAt }) } }).status();
    expect(view.operationsAvailable).toBe(false);
    expect(view.jobs[0]).toMatchObject({ stale: true, observed: false, nextRunAt: null });
  }
});

test('reads no mirrors on live, writes none on refresh and validates pagination before contacting the supervisor', async () => {
  const runner = jest.fn(async () => JSON.stringify({ status: 'success', data: { ...native, contract: 'agentx.operations/v1' } }));
  const mirror = jest.fn();
  const operations = createOperationsService({ env: { AGENTX_OPERATIONS_SSH_TARGET: 'test' }, runner, mirror });
  const readMirrors = jest.fn(() => { throw Error('private archive'); });
  const service = fixture({ operations, readMirrors, readBackup: () => { throw Error('private backup'); } });
  await expect(service.status({ offset: -1 })).rejects.toMatchObject({ status: 400 });
  expect(runner).not.toHaveBeenCalled();
  const view = await service.status({ refresh: true });
  expect(view.archiveAvailable).toBe(false);
  expect(view.jobs.map(row => row.id)).toEqual(['usage']);
  expect((await service.readOnly()).jobs).toEqual(view.jobs);
  expect(runner).toHaveBeenCalledTimes(1);
  expect(readMirrors).toHaveBeenCalledTimes(1);
  expect(mirror).not.toHaveBeenCalled();
});
