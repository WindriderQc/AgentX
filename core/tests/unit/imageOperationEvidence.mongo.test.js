'use strict';

// The queue must still see existing receipts when the image executor is down.
jest.mock('../../src/services/images/imageService', () => { throw new Error('Unexpected image service load'); });
jest.mock('../../src/services/images/comfyClient', () => { throw new Error('Unexpected worker client load'); });
const Images = require('../../models/ImageOperation');
const Runtime = require('../../models/RuntimeCoordination');
const queue = require('../../src/services/heavyWorkQueueEvidence');
const { hosts } = require('../../src/services/heavyWorkQueueContract');
const evidence = require('../../src/services/images/operationEvidence');
const config = require('../../src/services/images/config');
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const actionKey = 'fixture-image-action', requestHash = 'a'.repeat(64), workerUrl = 'http://127.0.0.1:8188';
const ollamaHosts = ['http://127.0.0.1:11434'];
const job = { kind: 'image', hosts: hosts([workerUrl, ...ollamaHosts]), executor: { mode: 'image-operation', operationId: id, actionKey, requestHash } };
const artifact = { sha256: 'b'.repeat(64), mimeType: 'image/png', width: 512, height: 512 };

beforeEach(async () => {
  await Promise.all([Images.deleteMany({}), Runtime.deleteMany({})]);
  await Images.create({ _id: id, actionKey, requestHash, workerUrl, state: 'queued', profile: { id: 'fixture' },
    request: { prompt: 'Synthetic scene' }, conversation: { sessionId: 'synthetic-family' } });
});
afterEach(() => { jest.restoreAllMocks(); });

test('native preflight and manual discovery only read the original identity, even across a lost response', async () => {
  jest.spyOn(config, 'loadConfig').mockReturnValue({ workerUrl, ollamaHosts });
  await expect(queue.preDispatch(job)).resolves.toBeUndefined();
  await expect(queue.preDispatch({ ...job, executor: { ...job.executor, requestHash: 'c'.repeat(64) } }))
    .rejects.toMatchObject({ statusCode: 409 });
  const manual = { ...job, executor: { actionKey } };
  expect(await queue.observe(manual)).toEqual({ operationId: id, terminal: false, awaitingDispatch: true });
  await Images.updateOne({ _id: id }, { $set: { state: 'generating', workerSlot: workerUrl, dispatchStarted: true } });
  const before = await Images.collection.findOne({ _id: id });
  expect(await queue.observe(manual)).toMatchObject({ operationId: id, runningConfirmed: true, terminal: false });
  await expect(queue.observe({ ...manual, operation: { id: other } })).rejects.toMatchObject({ statusCode: 404 });
  await expect(queue.observe({ ...job, operation: { id: other } })).rejects.toMatchObject({ statusCode: 409 });
  await expect(queue.observe({ ...job, executor: { ...job.executor, actionKey: 'other-action' } }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(await Images.collection.findOne({ _id: id })).toEqual(before);
  await Images.updateOne({ _id: id }, { $set: { state: 'unknown' } });
  expect(await queue.observe(job)).toMatchObject({ operationId: id, uncertain: true, terminal: false });
});

test('the queue only receives public artifact fields and respects expiration and explicit retention', async () => {
  const receipt = { id, state: 'completed', runtimeRestored: true };
  const visible = { ...receipt, artifact: { ...artifact, url: `/api/images/operations/${id}/image` } };
  await Images.updateOne({ _id: id }, { $set: { state: receipt.state, runtimeRestored: true, artifact: { ...artifact, path: 'private.png' } } });
  expect(await evidence.readReceipt(actionKey, id)).toEqual(visible);
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  await Images.updateOne({ _id: id }, { $set: { illustration: { expiresAt, contentRetained: true } } });
  expect(await evidence.readReceipt(actionKey, id)).toEqual(visible);
  await Images.updateOne({ _id: id }, { $set: { 'illustration.expiresAt': new Date(0).toISOString() } });
  expect(await evidence.readReceipt(actionKey, id)).toEqual(receipt);
  expect(await queue.observe(job)).toMatchObject({ operationId: id, terminal: true, state: 'completed', artifact: null });
  await Images.updateOne({ _id: id }, { $set: { 'illustration.keep.state': 'completed' } });
  expect(await evidence.readReceipt(actionKey, id)).toEqual(visible);
});
