'use strict';
jest.mock('../../src/services/clusterScheduleService', () => ({syncEntries: jest.fn(async () => ({}))}));
const {createOperationsService, projectSnapshot} = require('../../src/services/operationsJobsService');
const id = '12345678-1234-4234-8234-123456789012';
const snapshot = () => ({contract: 'agentx.operations/v1', revision: 1, available: true, observedAt: '2026-01-01T00:00:00Z',
  supervisor: {label: 'Server', lastTickAt: '2026-01-01T00:00:00Z'}, jobs: [{id: 'usage', name: 'Usage', kind: 'codex-usage', enabled: true,
    schedule: {type: 'interval', minutes: 15, timezone: 'UTC'}, state: 'never', hostLabel: 'Workstation', options: {token: 'private'}, path: '/private/root'}],
  history: [], inventory: {rows: []}});
const env = {AGENTX_OPERATIONS_SSH_TARGET: 'operator@server', AGENTX_OPERATIONS_ROOT: '/private/state', AGENTX_OPERATIONS_CONTROL: '/opt/agentx/control.py'};
const runnerFor = data => jest.fn(async () => ({stdout: JSON.stringify({status: 'success', data})}));

test('an unconfigured instance exposes an explicit empty state without SSH or Mongo', async () => {
  const runner = jest.fn();
  const service = createOperationsService({env: {}, runner});
  expect(await service.status()).toMatchObject({available: false, code: 'NOT_CONFIGURED'});
  expect(service.peek()).toEqual({available: false, code: 'NOT_CONFIGURED'});
  expect(runner).not.toHaveBeenCalled();
});
test('the observer refreshes without a page visit and local readers never retry a failed poll', async () => {
  jest.useFakeTimers();
  const runner = runnerFor(snapshot());
  const service = createOperationsService({env, runner, mirror: jest.fn()});
  try {
    expect(service.peek()).toEqual({available: false});
    service.startObserver();
    service.startObserver();
    await jest.advanceTimersByTimeAsync(0);
    expect(service.peek().available).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);
    runner.mockRejectedValueOnce(Error('unreachable'));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(service.peek()).toEqual({available: false});
    expect(runner).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(service.peek().available).toBe(true);
    service.stopObserver();
    await jest.advanceTimersByTimeAsync(180_000);
    expect(service.peek()).toEqual({available: false});
    expect(runner).toHaveBeenCalledTimes(3);
  } finally { service.stopObserver(); jest.useRealTimers(); }
});
test('a late observation cannot overwrite a newer failed read or a lost schedule update', async () => {
  const runner = runnerFor(snapshot());
  const service = createOperationsService({env, runner, mirror: jest.fn()});
  await service.status();
  let release;
  runner.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = service.status({refresh: true});
  runner.mockRejectedValueOnce(Error('unreachable'));
  await expect(service.status({refresh: true})).rejects.toMatchObject({code: 'NATIVE_OUTCOME_UNKNOWN'});
  release(JSON.stringify({status: 'success', data: snapshot()}));
  await pending;
  expect(service.peek().available).toBe(false);
  await service.status();
  expect(service.peek().available).toBe(true);
  runner.mockRejectedValueOnce(Error('unreachable'));
  await expect(service.patch('usage', {revision: 1, enabled: false})).rejects.toMatchObject({code: 'NATIVE_OUTCOME_UNKNOWN'});
  expect(service.peek().available).toBe(false);
});
test('status strips private paths/options and mirrors only the projected snapshot', async () => {
  const runner = runnerFor(snapshot()), mirror = jest.fn();
  const service = createOperationsService({env, runner, mirror});
  const data = await service.status();
  expect(JSON.stringify(data)).not.toContain('private');
  expect(mirror).toHaveBeenCalledWith(data);
  expect(runner.mock.calls[0][1]).toContain("python3 '/opt/agentx/control.py' --root '/private/state' status");
  await service.status();
  expect(runner).toHaveBeenCalledTimes(1);
});
test('the cluster timeline retains the native recurrence anchor after a manual run', async () => {
  const native = snapshot();
  native.jobs[0].nextRunAt = '2026-01-01T00:16:27Z';
  native.jobs[0].lastRun = {requestId: id, jobId: 'usage', state: 'completed', startedAt: '2026-01-01T00:05:00Z'};
  await createOperationsService({env, runner: runnerFor(native)}).status();
  const entries = require('../../src/services/clusterScheduleService').syncEntries.mock.calls.at(-1)[0];
  expect(entries[0].metadata.nextRunAtMs).toBe(Date.parse(native.jobs[0].nextRunAt));
});
test('a run retains its exact identity and revision through the named native entrance', async () => {
  const runner = runnerFor({requestId: id, jobId: 'usage', state: 'accepted'});
  const service = createOperationsService({env, runner, mirror: jest.fn()});
  expect(await service.run('usage', {requestId: id, revision: 3})).toMatchObject({requestId: id, state: 'accepted'});
  expect(runner.mock.calls[0][1]).toContain(`'--request' '${id}' '--revision' '3'`);
});
test('weekday reports keep the scheduled receipt separate from manual previews in Core and Cluster Schedule', async () => {
  const body = snapshot(), job = body.jobs[0];
  Object.assign(job, {kind: 'scheduled-report', state: 'completed', deliveryMuted: true,
    schedule: {type: 'weekdays', at: '08:15', timezone: 'America/Toronto'},
    lastRun: {requestId: id, jobId: job.id, trigger: 'manual', state: 'completed',
      startedAt: '2026-01-01T15:00:00Z', metrics: {verified: true, manualPreview: true, delivered: 1, deliveryMuted: 'yes'}},
    lastScheduledRun: {requestId: '72345678-1234-4234-8234-123456789012', jobId: job.id, trigger: 'scheduled',
      state: 'completed', startedAt: '2026-01-01T13:15:00Z', finishedAt: '2026-01-01T13:15:05Z',
      metrics: {verified: true, delivered: false, suppressed: true, privateMessage: 'secret', chatId: 123}}});
  const result = await createOperationsService({env, runner: runnerFor(body)}).status();
  expect(result.jobs[0].schedule.type).toBe('weekdays');
  expect(result.jobs[0].deliveryMuted).toBe(true);
  expect(result.jobs[0].lastRun.metrics).toEqual({verified: true, manualPreview: true});
  expect(result.jobs[0].lastScheduledRun.metrics).toEqual({verified: true, delivered: false, suppressed: true});
  expect(JSON.stringify(result)).not.toMatch(/secret|chatId/);
  const rows = require('../../src/services/clusterScheduleService').syncEntries.mock.calls.at(-1)[0];
  expect(rows[0]).toMatchObject({schedule: {type: 'cron', cron: '15 8 * * 1-5', timezone: 'America/Toronto'},
    lastRun: job.lastScheduledRun.startedAt, estimatedDurationMs: 5000});
  for (const extra of [{trigger: 'manual'}, {jobId: 'other'}, {metrics: {manualPreview: true}}, {requestId: 'invalid'}]) {
    const row = {...job, lastScheduledRun: {...job.lastScheduledRun, ...extra}};
    expect(projectSnapshot({...body, jobs: [row]}).jobs[0].lastScheduledRun).toBeNull();
  }
});
test('arbitrary commands, traversal, invalid identities and extra fields refuse before SSH', async () => {
  const runner = jest.fn(), service = createOperationsService({env, runner});
  for (const [job, body] of [['../../job', {requestId: id, revision: 1}], ['usage', {requestId: 'new', revision: 1}], ['usage', {requestId: id, revision: 1, command: 'anything'}]]) {
    await expect(service.run(job, body)).rejects.toMatchObject({status: 400});
  }
  await expect(service.patch('usage', {revision: 1, command: 'anything'})).rejects.toMatchObject({status: 400});
  await expect(service.patch('usage', {revision: 1, schedule: {type: 'interval', minutes: 15, command: 'anything'}})).rejects.toMatchObject({status: 400});
  expect(runner).not.toHaveBeenCalled();
});
test('a lost native reply exposes unknown without sending a replacement', async () => {
  const runner = jest.fn(async () => {throw Error('private connection details');});
  const service = createOperationsService({env, runner});
  await expect(service.run('usage', {requestId: id, revision: 1})).rejects.toMatchObject({code: 'NATIVE_OUTCOME_UNKNOWN'});
  expect(runner).toHaveBeenCalledTimes(1);
});
test('native revision refusal stays a conflict and settings are encoded rather than interpolated', async () => {
  const runner = jest.fn(async () => ({stdout: JSON.stringify({status: 'error', error: {code: 'REVISION_CONFLICT', message: 'Refresh', status: 409}})}));
  const service = createOperationsService({env, runner});
  await expect(service.patch('usage', {revision: 1, enabled: false})).rejects.toMatchObject({status: 409, code: 'REVISION_CONFLICT'});
  const command = runner.mock.calls[0][1];
  expect(command).toContain(Buffer.from('{"enabled":false}').toString('base64'));
  expect(command).not.toContain('"enabled"');
});
test('an unexpected native protocol cannot silently become a healthy empty list', () => {
  expect(() => projectSnapshot({jobs: []})).toThrow('incomplete');
});

test('weekly maintenance retains its native cadence and projects simulation counts without a manifest', async () => {
  const native = snapshot();
  native.jobs[0].kind = 'apt-maintenance-plan';
  native.jobs[0].schedule = {type: 'weekly', weekday: 6, at: '04:00', timezone: 'America/Toronto'};
  native.jobs[0].lastRun = {requestId: id, jobId: 'usage', state: 'completed', metrics: {simulationOnly: true,
    pendingPackages: 47, selectedPackages: 3, excludedPackages: 44, indexesFresh: false, privateManifest: 'secret', policyPath: '/secret'}};
  const data = await createOperationsService({env, runner: runnerFor(native)}).status();
  expect(data.jobs[0].schedule).toMatchObject({type: 'weekly', weekday: 6, at: '04:00'});
  expect(data.jobs[0].lastRun.metrics).toEqual({simulationOnly: true, pendingPackages: 47, selectedPackages: 3, excludedPackages: 44, indexesFresh: false});
  expect(JSON.stringify(data)).not.toContain('secret');
  const entries = require('../../src/services/clusterScheduleService').syncEntries.mock.calls.at(-1)[0];
  expect(entries[0].schedule).toEqual({type: 'cron', cron: '0 4 * * 0', timezone: 'America/Toronto'});
});

test('only verified scheduled local wrappers project a bounded Telegram quarantine count', () => {
  const body = snapshot();
  const job = body.jobs[0];
  job.kind = 'local-wrapper';
  const run = {requestId: id, jobId: job.id, trigger: 'scheduled', state: 'completed', exitCode: 0,
    finishedAt: body.observedAt, metrics: {verified: true, telegramQuarantined: 2, chatId: 123, pendingIds: ['private']}};
  function project(row, kind = job.kind) {
    return projectSnapshot({...body, jobs: [{...job, kind, lastRun: row}], history: [row]});
  }
  for (const telegramQuarantined of [0, 2, 1_000_000]) {
    const result = project({...run, metrics: {...run.metrics, telegramQuarantined}});
    for (const row of [result.jobs[0].lastRun, result.jobs[0].lastScheduledRun, result.history[0]]) {
      expect(row.metrics).toEqual({verified: true, telegramQuarantined});
    }
    expect(JSON.stringify(result)).not.toMatch(/pendingIds|chatId|private/);
  }
  for (const extra of [{trigger: 'manual'}, {state: 'failed'}, {jobId: 'other'}, {exitCode: 1}, {finishedAt: null}]) {
    expect(JSON.stringify(project({...run, ...extra}))).not.toContain('telegramQuarantined');
  }
  const invalid = [true, -1, 0.5, 1_000_001, '1', null].map(telegramQuarantined => ({telegramQuarantined}));
  for (const metrics of [{verified: false}, {verified: 1}, {manualPreview: true}, ...invalid]) {
    expect(JSON.stringify(project({...run, metrics: {...run.metrics, ...metrics}}))).not.toContain('telegramQuarantined');
  }
  expect(JSON.stringify(project(run, 'gmail-triage'))).not.toContain('telegramQuarantined');
});

test('an installed local window reaches the calendar without dispatching external declarations', async () => {
  const body = snapshot();
  const external = {hostLabel: 'Workstation', nativeId: 'check.timer', cadence: 'daily'};
  body.declarations = [{...external, options: {path: '/private'}, enabled: true}, {}, null];
  Object.assign(body.jobs[0], {kind: 'local-wrapper', schedule: {type: 'interval', minutes: 30,
    activeHours: [4, 24], anchorAt: '2020-01-01T00:01:00Z', timezone: 'America/Toronto'},
    lastRun: {requestId: id, jobId: 'usage', state: 'completed', trigger: 'scheduled', metrics: {verified: true}}});
  const result = await createOperationsService({env, runner: runnerFor(body)}).status();
  expect(result.declarations).toEqual([external]);
  expect(result.jobs).toHaveLength(1);
  expect(result.jobs[0].lastScheduledRun.requestId).toBe(id);
  expect(JSON.stringify(result)).not.toContain('private');
  const entries = require('../../src/services/clusterScheduleService').syncEntries.mock.calls.at(-1)[0];
  expect(entries).toHaveLength(1);
  expect(entries[0].schedule).toEqual({type: 'cron', cron: '1,31 4-23 * * *', timezone: 'America/Toronto'});
  body.jobs[0].schedule.activeHours = [24, 4];
  expect(() => projectSnapshot(body)).toThrow('window');
});
