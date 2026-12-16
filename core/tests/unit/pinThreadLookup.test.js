'use strict';

const HostPreference = require('../../models/HostPreference');
const hostConfig = require('../../src/helpers/ollamaHostConfig');
const { pinRunnerOptions, pinNumThread, watchdogProbeOptions } = require('../../src/services/pinThreadLookup');

const HOST = 'http://cpu-thread-host:11435';

beforeEach(async () => {
  hostConfig.setRegisteredHosts([{ id: 'cpu-thread-host', url: HOST, residency: 'cpu' }]);
  await HostPreference.deleteMany({});
  await HostPreference.create({ hostUrl: HOST, hostKey: 'cpu-thread-host', pinnedModels: [
    { model: 'gemma4:26b-a4b-it-qat', contextSize: 32768, numThread: 6 },
    { model: 'qllama/bge-m3:f16' }
  ] });
});

test('reads the pinned thread count, 0 when unset or unknown', async () => {
  await expect(pinNumThread(HOST, 'gemma4:26b-a4b-it-qat')).resolves.toBe(6);
  await expect(pinNumThread(HOST, 'qllama/bge-m3:f16')).resolves.toBe(0);
  await expect(pinNumThread(HOST, 'other:1b')).resolves.toBe(0);
  await expect(pinNumThread('http://nowhere:11434', 'gemma4:26b-a4b-it-qat')).resolves.toBe(0);
});

test('a watchdog probe keeps the resident runner options so it never reloads it', async () => {
  await expect(watchdogProbeOptions(HOST, 'gemma4:26b-a4b-it-qat', 32768))
    .resolves.toEqual({ num_predict: 1, num_ctx: 32768, num_thread: 6 });
  await expect(watchdogProbeOptions(HOST, null, null)).resolves.toEqual({ num_predict: 1 });
  await expect(watchdogProbeOptions('http://gpu:11434', 'gemma4:12b-it-qat', 114688))
    .resolves.toEqual({ num_predict: 1, num_ctx: 114688 });
});

test('restores the draft setting and sends it on a GPU watchdog probe', async () => {
  const gpu = 'http://gpu:11434';
  await HostPreference.create({ hostUrl: gpu, hostKey: 'gpu', pinnedModels: [
    { model: 'example:latest', contextSize: 8192, draftNumPredict: 3 }
  ] });
  await expect(pinRunnerOptions(gpu, 'example')).resolves.toEqual({ draftNumPredict: 3 });
  await expect(watchdogProbeOptions(gpu, 'example', 8192))
    .resolves.toEqual({ num_predict: 1, num_ctx: 8192, draft_num_predict: 3 });
});

test('only a matching judge context and pin inherit draft and permanent residency', async () => {
  const gpu = 'http://judge:11434';
  await HostPreference.create({ hostUrl: gpu, hostKey: 'judge', pinnedModels: [
    { model: 'example:latest', contextSize: 8192, draftNumPredict: 0, numThread: 4 },
    { model: 'another:latest', contextSize: 8192, keepAlive: 30 }
  ] });
  const exact = { judgeContext: 8192 };
  await expect(pinRunnerOptions(gpu, 'example', exact)).resolves.toEqual({ numThread: 4, draftNumPredict: 0, keepAlive: -1 });
  await expect(pinRunnerOptions(gpu, 'example', { judgeContext: 4096 })).resolves.toEqual({ numThread: 4 });
  await expect(pinRunnerOptions(gpu, 'another', exact)).resolves.toEqual({});
  await expect(pinRunnerOptions(gpu, 'other', exact)).resolves.toEqual({});
});
