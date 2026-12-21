const express = require('express');
const request = require('supertest');

const mockGetAllModels = jest.fn();
const mockGetModelSources = jest.fn();
const mockOpenClawSource = jest.fn();
const mockOpenClawModels = jest.fn();
jest.mock('../../src/services/execution/openclawSources', () => ({
  readOpenClawSource: (...args) => mockOpenClawSource(...args),
  openClawModels: (...args) => mockOpenClawModels(...args)
}));

jest.mock('../../src/services/modelAggregator', () => ({
  getAllModels: (...args) => mockGetAllModels(...args),
  getModelSources: (...args) => mockGetModelSources(...args)
}));

describe('Unified models routes', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REQUIRE_PROFILED_MODELS;

    mockGetAllModels.mockResolvedValue([
      {
        name: 'gemma4:26b',
        displayName: 'Gemma 4 26B',
        readiness: { stage: 'profiled', profileDepth: 'standard', benchmarkQualified: true, stale: false, isReady: true },
        deployment: { status: 'available' }
      },
      {
        name: 'mystery-model',
        displayName: 'Mystery Model',
        readiness: { stage: 'available', benchmarkQualified: false, stale: false, isReady: false },
        deployment: { status: 'available' }
      }
    ]);

    mockGetModelSources.mockResolvedValue({
      ollama: { hosts: [{ url: 'http://secondary:11434', name: 'Host Beta' }], count: 2 },
      custom: { count: 0 },
      registry: { count: 2 }
    });

    app = express();
    app.use(express.json());
    app.use('/api/models', require('../../routes/models-unified'));
  });

  it.each([
    ['RUNTIME_MUTATION_LEASE_DENIED', true],
    ['OLLAMA_MUTATION_TERMINAL_UNVERIFIED', false],
    ['RUNTIME_MUTATION_RELEASE_UNVERIFIED', false]
  ])('identifies only pre-dispatch unload refusals on HTTP 409 (%s)', async (code, retryable) => {
    const priorHost = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = 'http://target.test:11434';
    const operations = require('../../src/services/ollamaModelOperations');
    const message = 'busy';
    const stop = jest.spyOn(operations, 'stopModel')
      .mockRejectedValueOnce(Object.assign(new Error(message), { statusCode: 409, code }));
    try {
      const response = await request(app).post('/api/models/ollama/stop')
        .send({ name: 'temporary', host: process.env.OLLAMA_HOST }).expect(409);
      expect(response.body).toEqual({ status: 'error', message, ...(retryable ? { code } : {}) });
    } finally {
      stop.mockRestore();
      if (priorHost === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = priorHost;
    }
  });

  it('publishes both execution sources independently of Ollama inventory', async () => {
    mockOpenClawSource.mockResolvedValue({ id: 'openclaw', configured: true, available: true });
    const response = await request(app).get('/api/models/execution-sources').expect(200);
    expect(response.body.sources.map(source => source.id)).toEqual(['local', 'openclaw']);
    expect(mockGetAllModels).not.toHaveBeenCalled();
  });

  it('native selection reads its source catalogue independently of the local profiler gate', async () => {
    process.env.REQUIRE_PROFILED_MODELS = 'true';
    mockOpenClawModels.mockResolvedValue([{ name: 'openclaw:model:fixture/model', chatAllowed: true }]);
    const response = await request(app).get('/api/models/all?host=openclaw&scope=runtime').expect(200);
    expect(response.body[0].name).toBe('openclaw:model:fixture/model');
    expect(response.headers['x-require-profiled-models']).toBe('false');
    expect(response.headers['x-model-evidence']).toBe('runtime-source');
    expect(mockGetAllModels).not.toHaveBeenCalled();
  });

  it('returns /all as a flat array with readiness data', async () => {
    const response = await request(app)
      .get('/api/models/all?host=http%3A%2F%2Fsecondary%3A11434&status=available')
      .expect(200);

    expect(Array.isArray(response.body)).toBe(true);
    expect(response.body[0].readiness).toEqual({
      stage: 'profiled', profileDepth: 'standard', benchmarkQualified: true, stale: false, isReady: true
    });
    expect(response.headers['x-require-profiled-models']).toBe('false');
    expect(mockGetAllModels).toHaveBeenCalledWith(expect.objectContaining({
      filters: expect.objectContaining({
        host: 'http://secondary:11434',
        status: 'available'
      })
    }));
  });

  it('marks unprofiled models as chat-blocked when REQUIRE_PROFILED_MODELS=true', async () => {
    process.env.REQUIRE_PROFILED_MODELS = 'true';

    const response = await request(app)
      .get('/api/models/all')
      .expect(200);

    expect(response.body[0].chatAllowed).toBe(true);
    expect(response.body[1].chatAllowed).toBe(false);
    expect(response.headers['x-require-profiled-models']).toBe('true');
  });

  it('serves a runtime-only catalog without optional evidence work when the chat gate is off', async () => {
    const response = await request(app)
      .get('/api/models/all?scope=runtime&host=http%3A%2F%2Fsecondary%3A11434&status=available')
      .expect(200);

    expect(response.headers['x-model-evidence']).toBe('deferred');
    expect(mockGetAllModels).toHaveBeenCalledWith(expect.objectContaining({
      includeOllama: true,
      includeCustom: false,
      includeRegistry: false,
      includeEvidence: false,
      useCache: false
    }));
  });

  it('keeps authoritative evidence enabled when the profiled-model gate is active', async () => {
    process.env.REQUIRE_PROFILED_MODELS = 'true';

    const response = await request(app)
      .get('/api/models/all?scope=runtime')
      .expect(200);

    expect(response.headers['x-model-evidence']).toBe('available');
    expect(mockGetAllModels).toHaveBeenCalledWith(expect.objectContaining({
      includeCustom: true,
      includeRegistry: true,
      includeEvidence: true,
      useCache: true
    }));
  });

  it('returns /catalog with envelope metadata for the catalog UI', async () => {
    const response = await request(app)
      .get('/api/models/catalog')
      .expect(200);

    expect(response.body.status).toBe('success');
    expect(response.body.data.models).toHaveLength(2);
    expect(response.body.data.sources.ollama.count).toBe(2);
    expect(response.body.data.config.requireProfiledModels).toBe(false);
    expect(mockGetAllModels).toHaveBeenCalledWith(expect.objectContaining({
      useCache: false,
      deduplicateOllama: false
    }));
  });
});
