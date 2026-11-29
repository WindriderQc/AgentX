'use strict';

const { TOOLS, handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
const autonomy = require('../../src/services/pipelineCodingAutonomyService');
const { CodingDispatchControl } = require('../../integrations/runtime-bridges/coding-dispatch-control');
const router = require('../../src/services/modelRouterConfig');
const hosts = require('../../src/helpers/ollamaHostConfig');

const call = async (name, args) => (await handleOwnerMcp({
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args }
})).result;
afterEach(() => {
  autonomy.configureControl(null);
  jest.restoreAllMocks();
});

test('registry reads preserve admission and profile without contacting workers or returning SSH details', async () => {
  const sshRunner = jest.fn();
  const worker = { id: 'build', profiles: ['code'], harness: 'opencode', sshTarget: 'operator@worker.test' };
  autonomy.configureControl(new CodingDispatchControl({ sshRunner, executors: [
    worker, { ...worker, id: 'drain', sshTarget: 'operator@other.test', acceptNewWork: false },
    { ...worker, id: 'off', sshTarget: 'operator@off.test', enabled: false }
  ] }));
  const result = (await call('pipeline_executors', { profile: 'code' })).structuredContent;
  expect(result.executors.map(r => [r.id, r.enabled, r.acceptNewWork])).toEqual([
    ['build', true, true], ['drain', true, false], ['off', false, true]
  ]);
  expect(result.executors[0]).not.toHaveProperty('sshTarget');
  expect(result.executors[0]).not.toHaveProperty('remoteRoot');
  expect((await call('pipeline_executors', { profile: 'report' })).structuredContent.executors).toEqual([]);
  expect(sshRunner).not.toHaveBeenCalled();
  autonomy.configureControl(null);
  expect((await call('pipeline_executors', {})).structuredContent.error).toBe('CODING_DISPATCH_UNAVAILABLE');
});

test('route read follows the effective task and joins the registered endpoint without exposing credentials', async () => {
  jest.spyOn(router, 'ensureTaskModelOverridesLoaded').mockResolvedValue({});
  jest.spyOn(router, 'refreshHosts').mockImplementation(() => {});
  jest.replaceProperty(router, 'HOSTS', { lane: 'http://example:private@worker.test:11435' });
  jest.spyOn(router, 'getEffectiveTaskModels').mockReturnValue({
    ops_watch: { model: 'sample', host: 'lane' },
    delegated: { model: null, host: null, role: 'writer' },
    unresolved: { model: 'sample', host: 'missing' }
  });
  jest.spyOn(hosts, 'getConfiguredHosts').mockReturnValue([
    { id: 'lane', url: 'http://worker.test:11435', name: 'Worker CPU', residency: 'cpu' }
  ]);
  const result = (await call('task_route', { taskType: 'ops_watch' })).structuredContent;
  expect(result).toMatchObject({ taskType: 'ops_watch', route: { model: 'sample', host: 'lane' },
    host: { id: 'lane', hostname: 'worker.test', name: 'Worker CPU', residency: 'cpu' } });
  expect(JSON.stringify(result)).not.toContain('private');
  expect((await call('task_route', { taskType: 'delegated' })).structuredContent)
    .toMatchObject({ route: { role: 'writer' }, host: null });
  expect((await call('task_route', { taskType: 'unresolved' })).structuredContent.host).toBeNull();
  expect((await call('task_route', { taskType: 'constructor' })).structuredContent.error).toBe('UNKNOWN_TASK_TYPE');
});

test.each([
  ['pipeline_executors', { profile: 'code', launch: true }], ['pipeline_executors', { profile: 'invalid' }],
  ['task_route', {}], ['task_route', { taskType: 'ops_watch', audience: 'family' }]
])('%s rejects invalid inputs before reading', async (name, input) => {
  expect(TOOLS.find(tool => tool.name === name).annotations.readOnlyHint).toBe(true);
  expect((await call(name, input)).isError).toBe(true);
});
