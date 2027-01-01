'use strict';

// The router configuration routes, the task-route writes, the maintenance
// lease and inference admission all run for real in the suite's private Mongo
// database. No model host is contacted.
process.env.OLLAMA_HOST = 'http://primary.test:11434';
process.env.OLLAMA_HOST_SECONDARY = 'http://secondary.test:11434';
process.env.OLLAMA_HOST_TERTIARY = 'http://tertiary.test:11434';

jest.mock('../../src/services/ragServiceClient', () => ({ getRagServiceClient: jest.fn(() => ({})) }));
jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const { startTestHttpHarness } = require('../helpers/testHttpServer');
const RouterTaskConfig = require('../../models/RouterTaskConfig');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const runtime = require('../../src/services/runtimeCoordinationService');
const routerConfig = require('../../src/services/modelRouterConfig');

const hosts = [process.env.OLLAMA_HOST, process.env.OLLAMA_HOST_SECONDARY];
const route = { model: 'routed-model', host: 'secondary' };
const infer = (host, requestId) => runtime.acquireInference({
  host, requestId, principal: 'test-client', model: 'model-a'
});
const lease = async () => (await RuntimeCoordination.findById('runtime').lean())?.maintenance || null;
const lastReceipt = async () => (await RuntimeCoordination.findById('runtime').select('+releaseReceipts').lean())
  .releaseReceipts.at(-1);
const stored = () => RouterTaskConfig.find({}).lean();

const app = express();
app.use(express.json());
app.use('/api', require('../../routes/api'));

describe('router task configuration under the runtime mutation lease', () => {
  let http;
  const putTask = (taskType, body) => http.request.put(`/api/router/config/tasks/${taskType}`).send(body);
  const putBulk = taskModels => http.request.put('/api/router/config').send({ taskModels });
  async function expectEveryHostAdmitted(label) {
    expect(await lease()).toBeNull();
    for (const [index, host] of hosts.entries()) {
      expect(await infer(host, `${label}-${index}`)).toMatchObject({ acquired: true });
    }
  }
  async function expectEveryHostQuarantined(scope) {
    expect(await lease()).toMatchObject({ state: 'UNKNOWN', scope, hosts: [] });
    for (const [index, host] of hosts.entries()) {
      expect(await infer(host, `quarantined-${index}`)).toMatchObject({ acquired: false, recoveryRequired: true });
    }
  }

  beforeAll(async () => { http = await startTestHttpHarness(app, { transport: process.platform === 'win32' ? 'pipe' : 'tcp' }); });
  afterAll(async () => { await http.close(); });
  beforeEach(async () => {
    await RuntimeCoordination.deleteMany({});
    await routerConfig.resetAllTaskModelOverrides();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await RuntimeCoordination.deleteMany({});
    await routerConfig.resetAllTaskModelOverrides();
  });

  test.each([
    ['an unknown host', 'quick_chat', { model: 'routed-model', host: 'no-such-host' }, 400],
    ['a missing model', 'quick_chat', { host: 'secondary' }, 400],
    ['a host given with a role', 'quick_chat', { role: 'conversation', host: 'secondary' }, 400],
    ['an unknown task', 'no-such-task', route, 404],
    ['an unknown task to reset', 'no-such-task', { resetToDefault: true }, 404],
    ['the rebuild-only embeddings task', 'embeddings', route, 409]
  ])('a task route refused for %s releases the lease and leaves every host admitted', async (label, taskType, body, status) => {
    const response = await putTask(taskType, body);

    expect(response.status).toBe(status);
    expect(await stored()).toEqual([]);
    expect(await lastReceipt()).toMatchObject({
      coordinationKind: 'maintenance', released: true, scope: `router-task-config:${taskType}`
    });
    await expectEveryHostAdmitted('after-refusal');
  });

  test('a bulk update with one invalid entry writes nothing and releases the lease', async () => {
    const response = await putBulk({ quick_chat: route, general_chat: { model: 'routed-model', host: 'no-such-host' } });

    expect(response.status).toBe(400);
    expect(await stored()).toEqual([]);
    expect(routerConfig.getTaskModelConfigState().quick_chat.isOverride).toBe(false);
    expect(await lastReceipt()).toMatchObject({ released: true, scope: 'router-task-config:bulk-update' });
    await expectEveryHostAdmitted('after-bulk-refusal');
  });

  test('a task route whose write outcome is lost stays quarantined', async () => {
    jest.spyOn(RouterTaskConfig, 'findOneAndUpdate')
      .mockRejectedValue(new Error('connection closed before the write was acknowledged'));

    const response = await putTask('quick_chat', route);

    expect(response.status).toBe(500);
    await expectEveryHostQuarantined('router-task-config:quick_chat');
  });

  test('a bulk update that fails after its first write stays quarantined', async () => {
    const write = RouterTaskConfig.findOneAndUpdate.bind(RouterTaskConfig);
    jest.spyOn(RouterTaskConfig, 'findOneAndUpdate')
      .mockImplementationOnce((...args) => write(...args))
      .mockRejectedValueOnce(new Error('connection closed before the write was acknowledged'));

    const response = await putBulk({ quick_chat: route, general_chat: route });

    expect(response.status).toBe(500);
    expect((await stored()).map(item => item.taskType)).toEqual(['quick_chat']);
    await expectEveryHostQuarantined('router-task-config:bulk-update');
  });

  test('valid changes are written and the lease is released', async () => {
    const saved = await putTask('quick_chat', route);
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ taskType: 'quick_chat', isOverride: true, effective: route });
    expect(await stored()).toEqual([expect.objectContaining({ taskType: 'quick_chat', ...route })]);

    const bulk = await putBulk({ quick_chat: { resetToDefault: true }, general_chat: route });
    expect(bulk.status).toBe(200);
    expect((await stored()).map(item => item.taskType)).toEqual(['general_chat']);
    await expectEveryHostAdmitted('after-success');
  });
});
