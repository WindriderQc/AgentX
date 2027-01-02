'use strict';

jest.mock('node-fetch', () => jest.fn());
jest.mock('../../src/services/runtimeMutationLeaseService', () => ({
  beginRuntimeMutation: jest.fn()
}));

const fetch = require('node-fetch');
const { beginRuntimeMutation } = require('../../src/services/runtimeMutationLeaseService');
const operations = require('../../src/services/ollamaModelOperations');

function lifecycle() {
  return {
    signal: new AbortController().signal,
    markDispatched: jest.fn(),
    assertActive: jest.fn(),
    complete: jest.fn(async () => ({ released: true })),
    abandon: jest.fn(async () => ({ quarantined: true }))
  };
}

describe('Ollama model mutations use durable runtime coordination', () => {
  const declared = process.env.AGENTX_OLLAMA_MODEL_STORES_JSON;
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.AGENTX_OLLAMA_MODEL_STORES_JSON;
  });
  afterAll(() => {
    if (declared === undefined) delete process.env.AGENTX_OLLAMA_MODEL_STORES_JSON;
    else process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = declared;
  });

  test.each([
    ['pull', () => operations.pullModel('http://host:11434', 'model-a', { principal: 'operator-token' }), '/api/pull', '{"status":"success"}'],
    ['start', () => operations.startModel('http://host:11434', 'model-a', '5m', { principal: 'operator-token' }), '/api/generate', '{"done":true}'],
    ['stop', () => operations.stopModel('http://host:11434', 'model-a', { principal: 'operator-token' }), '/api/generate', '{"done":true}'],
    ['delete', () => operations.deleteModel('http://host:11434', 'model-a', { principal: 'operator-token' }), '/api/delete', '']
  ])('%s holds maintenance through the full response body', async (_action, invoke, path, terminalBody) => {
    const lease = lifecycle();
    beginRuntimeMutation.mockResolvedValueOnce(lease);
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: jest.fn(async () => terminalBody)
    });
    await invoke();
    expect(beginRuntimeMutation).toHaveBeenCalledWith(expect.objectContaining({ principal: 'operator-token' }));
    // Memory on one device: a host lease. A model store nothing declares:
    // global maintenance.
    const requested = beginRuntimeMutation.mock.calls[0][0];
    if (['start', 'stop'].includes(_action)) {
      expect(requested).toMatchObject({ scope: 'host', hosts: ['http://host:11434'] });
    } else {
      expect(requested.scope).toBe(`ollama-${_action}:http://host:11434:model-a`);
      expect(requested).not.toHaveProperty('hosts');
    }
    expect(fetch.mock.calls[0][0]).toBe(`http://host:11434${path}`);
    if (_action === 'start') expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      truncate: false, shift: false, keep_alive: '5m',
    });
    expect(lease.markDispatched.mock.invocationCallOrder[0])
      .toBeLessThan(lease.complete.mock.invocationCallOrder[0]);
    expect(lease.complete).toHaveBeenCalledTimes(1);
    expect(lease.abandon).not.toHaveBeenCalled();
  });

  test.each([
    ['pull', () => operations.pullModel('http://host:11434', 'model-a'), '{"status":"success"}'],
    ['delete', () => operations.deleteModel('http://host:11434', 'model-a'), '']
  ])('%s on a declared model store asks for a host lease over its endpoints', async (_action, invoke, terminalBody) => {
    process.env.AGENTX_OLLAMA_MODEL_STORES_JSON = JSON.stringify([
      { id: 'store', endpoints: ['http://host:11435', 'http://host:11434'] }
    ]);
    beginRuntimeMutation.mockResolvedValueOnce(lifecycle());
    fetch.mockResolvedValueOnce({ ok: true, status: 200, text: jest.fn(async () => terminalBody) });
    await invoke();
    expect(beginRuntimeMutation.mock.calls[0][0]).toMatchObject({
      scope: 'host', hosts: ['http://host:11434', 'http://host:11435']
    });
  });

  test('a start on a pinned host loads the pin exactly and refuses another model', async () => {
    const hostPreferenceService = { getByHost: jest.fn(async () => ({
      pinnedModels: [{ model: 'model-a', contextSize: 196608, keepAlive: -1 }]
    })) };
    const lease = lifecycle();
    beginRuntimeMutation.mockResolvedValueOnce(lease);
    fetch.mockResolvedValueOnce({ ok: true, status: 200, text: jest.fn(async () => '{"done":true}') });
    await operations.startModel('http://host:11434', 'model-a', '10m', { hostPreferenceService });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ keep_alive: -1, options: { num_ctx: 196608 } });
    await expect(operations.startModel('http://host:11434', 'model-b', '10m', { hostPreferenceService }))
      .rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH', statusCode: 409 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(beginRuntimeMutation).toHaveBeenCalledTimes(1);
  });

  test('transport ambiguity quarantines and never releases the maintenance fence', async () => {
    const lease = lifecycle();
    beginRuntimeMutation.mockResolvedValueOnce(lease);
    const failure = new Error('socket reset after dispatch');
    fetch.mockRejectedValueOnce(failure);
    await expect(operations.pullModel('http://host:11434', 'model-a', { principal: 'operator-token' }))
      .rejects.toBe(failure);
    expect(lease.abandon).toHaveBeenCalledWith(failure);
    expect(lease.complete).not.toHaveBeenCalled();
  });

  test('HTTP 500 after a possible mutation stays UNKNOWN instead of reopening the host', async () => {
    const lease = lifecycle();
    beginRuntimeMutation.mockResolvedValueOnce(lease);
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: jest.fn(async () => '{"error":"write outcome unknown"}')
    });

    await expect(operations.deleteModel('http://host:11434', 'model-a'))
      .rejects.toMatchObject({ code: 'OLLAMA_MUTATION_TERMINAL_UNVERIFIED', statusCode: 502 });
    expect(lease.abandon).toHaveBeenCalledTimes(1);
    expect(lease.complete).not.toHaveBeenCalled();
  });

  test.each([
    ['pull', () => operations.pullModel('http://host:11434', 'model-a'), '{"status":"downloading"}'],
    ['start', () => operations.startModel('http://host:11434', 'model-a'), '{"done":false}'],
    ['stop', () => operations.stopModel('http://host:11434', 'model-a'), 'not-json'],
    ['delete', () => operations.deleteModel('http://host:11434', 'model-a'), '{"status":"success"}'],
    ['pull-with-error', () => operations.pullModel('http://host:11434', 'model-a'), '{"status":"success","error":"failed"}'],
    ['start-with-error', () => operations.startModel('http://host:11434', 'model-a'), '{"done":true,"error":"failed"}']
  ])('%s quarantines a non-terminal success response', async (_action, invoke, terminalBody) => {
    const lease = lifecycle();
    beginRuntimeMutation.mockResolvedValueOnce(lease);
    fetch.mockResolvedValueOnce({ ok: true, status: 200, text: jest.fn(async () => terminalBody) });

    await expect(invoke()).rejects.toMatchObject({ code: 'OLLAMA_MUTATION_TERMINAL_INVALID' });

    expect(lease.abandon).toHaveBeenCalledTimes(1);
    expect(lease.complete).not.toHaveBeenCalled();
  });
});
