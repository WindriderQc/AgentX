/**
 * Characterization tests for POST /api/inference/generate — executor groundwork.
 *
 * The follow-up extracts this handler into a reusable executor "without contract change"
 * and then migrates callers one canary at a time. That requirement is only
 * checkable against an oracle, and the existing suites pin exact-artifact
 * routing, timeouts (inferenceTimeout), and the host allowlist —
 * not the invariants the card actually names: claims, host gate, cancellation,
 * and exactly-once telemetry.
 *
 * These tests pin CURRENT behaviour deliberately, including anything that later
 * turns out to be wrong. That is what a characterization suite is for: the
 * extraction must be provably behaviour-preserving first, and any correction is
 * a separate, visible change afterwards.
 *
 * The failure mode most worth guarding: an extraction that records telemetry in
 * both the new executor and the old route path. Double-counted inference logs
 * are invisible in a diff, silently corrupt cost and usage analytics, and are
 * very hard to notice after the fact.
 */

const express = require('express');
const request = require('supertest');
const fetch = require('node-fetch');

jest.mock('node-fetch');

jest.mock('../../config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/services/modelRouter', () => ({
  getRoutingStatus: jest.fn(),
  classifyQuery: jest.fn(),
  getModelHealth: jest.fn(),
  getAllModelsHealth: jest.fn(),
  getTargetForModel: jest.fn(() => 'http://primary:11434'),
  recordInference: jest.fn(),
  resolveHostKey: jest.fn((url) => (url && url.includes('primary') ? 'primary' : null)),
}));

jest.mock('../../src/services/modelRouterConfig', () => ({
  HOSTS: { primary: 'http://primary:11434' },
  TASK_MODELS: {},
  buildRouterConfigPayload: jest.fn(),
  ensureTaskModelOverridesLoaded: jest.fn(),
  getAdvisoryModelForTask: jest.fn(),
  getDefaultTaskModels: jest.fn(() => ({})),
  getModelForTask: jest.fn(),
  resolvePreferredTaskEntry: jest.fn(),
  resetAllTaskModelOverrides: jest.fn(),
  resetTaskModelOverride: jest.fn(),
  saveTaskModelOverride: jest.fn(),
}));

jest.mock('../../src/services/modelReadinessService', () => ({
  getModelReadiness: jest.fn(async () => ({
    readiness: { stage: 'available', benchmarkQualified: false, stale: false, isReady: false }
  })),
}));

jest.mock('../../src/services/inferenceAdmissionService', () => ({
  beginInferenceAdmission: jest.fn(async ({ signal } = {}) => ({
    signal: signal || new AbortController().signal,
    markDispatched: jest.fn(),
    assertActive: jest.fn(),
    complete: jest.fn(async () => ({ released: true })),
    abandon: jest.fn(async () => ({ released: true })),
  })),
}));

jest.mock('../../src/services/hostPreferenceService', () => ({
  getAll: jest.fn(async () => []),
  getByHost: jest.fn(async () => null),
  hasActiveBenchmarkClaim: jest.fn((pref) => !!(pref?.status === 'benchmarking' || pref?.benchmarkClaim?.batchId)),
  get: jest.fn(async () => null),
  upsert: jest.fn(async () => ({})),
  reload: jest.fn(async () => {}),
  start: jest.fn(),
  stop: jest.fn(),
}));

jest.mock('../../src/services/artifactIdentityService', () => ({
  ...jest.requireActual('../../src/services/artifactIdentityService'),
  resolveArtifactIdentity: jest.fn(jest.requireActual('../../src/services/artifactIdentityService').resolveArtifactIdentity)
}));

jest.mock('../../src/services/runtimeWorkloadAdmission', () => ({
  ...jest.requireActual('../../src/services/runtimeWorkloadAdmission'),
  profilerReservesHost: jest.fn(async () => false),
  workloadSharesHost: jest.fn(async () => false)
}));
jest.mock('../../src/services/buddyEvents', () => ({ emit: jest.fn() }));
jest.mock('../../src/services/routing/taskFallbackLadder', () => ({
  ...jest.requireActual('../../src/services/routing/taskFallbackLadder'),
  fallbackAfterRefusal: jest.fn(async () => null),
}));
jest.mock('../../src/services/alertService', () => ({ getAlertService: jest.fn(() => null) }));

const hostGate = require('../../src/services/hostGate');
const hostPreferenceService = require('../../src/services/hostPreferenceService');
const logger = require('../../config/logger');
const { recordInference } = require('../../src/services/modelRouter');
const {
  ensureTaskModelOverridesLoaded,
  getAdvisoryModelForTask,
  getModelForTask,
} = require('../../src/services/modelRouterConfig');
const apiRoutes = require('../../routes/api');
const { fallbackAfterRefusal } = require('../../src/services/routing/taskFallbackLadder');
const { executeInference } = require('../../src/services/inferenceService');

describe('caller-neutral generation entry point', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  beforeEach(() => {
    jest.clearAllMocks();
    hostGate._resetForTests();
    delete process.env.REQUIRE_PROFILED_MODELS;
  });

  test.each([
    { model: 'test-model', prompt: 'hello' },
    { model: 'test-model', messages: [{ role: 'user', content: 'hello' }], rawResponse: true },
    { model: 'test-model', prompt: 'hello', callerDetail: 'nestor/panel/ask', options: { num_ctx: 4096, num_predict: 12 } },
    { prompt: 'missing model' },
    { model: 'test-model', prompt: 'hello', useAdapted: true },
  ])('HTTP and in-process consumers preserve the same result for %j', async (body) => {
    mockOllamaOk();
    const http = await request(app).post('/api/inference/generate').send(body);
    const upstream = fetch.mock.calls.filter(([url]) => /\/api\/(chat|generate)$/.test(url));
    const records = recordInference.mock.calls.length;
    jest.clearAllMocks();
    mockOllamaOk();
    const direct = await executeInference(body);
    await new Promise(resolve => process.nextTick(resolve));
    expect(direct.status).toBe(http.status);
    expect(JSON.parse(JSON.stringify(direct.body))).toEqual(http.body);
    for (const [name, value] of Object.entries(direct.headers)) {
      expect(String(value)).toBe(http.headers[name.toLowerCase()]);
    }
    const directUpstream = fetch.mock.calls.filter(([url]) => /\/api\/(chat|generate)$/.test(url));
    expect(directUpstream.map(([url, options]) => [url, options.body]))
      .toEqual(upstream.map(([url, options]) => [url, options.body]));
    expect(recordInference).toHaveBeenCalledTimes(records);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/api/inference/'))).toBe(false);
  });

  test('an explicit identity request returns the current digest without requiring a qualified performance profile', async () => {
    const { resolveArtifactIdentity } = require('../../src/services/artifactIdentityService');
    mockOllamaOk();
    const ordinary = await request(app).post('/api/inference/generate').send({ model: 'test-model', prompt: 'hello' });
    expect(ordinary.status).toBe(200);
    expect(resolveArtifactIdentity).not.toHaveBeenCalled();
    const artifact = { model: 'test-model:latest', hostUrl: 'http://primary:11434', hostId: 'primary',
      digest: 'a'.repeat(64), runtimeFingerprint: 'b'.repeat(64), identityQualified: true, registryQualified: true };
    resolveArtifactIdentity.mockResolvedValueOnce(artifact);
    const exact = await request(app).post('/api/inference/generate').send({ model: 'test-model', prompt: 'hello',
      responseMode: 'normalized', includeArtifactIdentity: true });
    expect(exact.status).toBe(200);
    expect(exact.body.agentx_contract.artifact).toMatchObject({ digest: artifact.digest,
      runtimeFingerprint: artifact.runtimeFingerprint, identityQualified: true });
    expect(resolveArtifactIdentity).toHaveBeenCalledTimes(1);
    expect(exact.body.agentx_contract.qualification.qualified).toBe(false);
  });

  test('an oversized photo reaches Ollama shrunk by Core, with the count in a header', async () => {
    const jpeg = require('jpeg-js');
    const width = 2600, height = 1300;
    const photo = jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, 90) }, 90).data.toString('base64');
    const capture = {};
    mockOllamaOk(capture);
    const res = await executeInference({
      model: 'test-model', rawResponse: true, messages: [{ role: 'user', content: 'describe', images: [photo] }] });
    expect(res.status).toBe(200);
    expect(res.headers['X-AgentX-Images-Resized']).toBe('1/1');
    const sent = JSON.parse(capture.opts.body).messages[0].images[0];
    const out = jpeg.decode(Buffer.from(sent, 'base64'));
    expect([out.width, out.height]).toEqual([2048, 1024]);
  });

  test('an already-cancelled internal call neither dispatches nor invents an inference', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(executeInference({ model: 'test-model', prompt: 'hello' }, { signal: controller.signal }))
      .resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordInference).not.toHaveBeenCalled();
  });
});

/** Ollama answers normally for the exact requested model. */
function mockOllamaOk(capture = {}) {
  fetch.mockImplementation((url, opts) => {
    if (typeof url === 'string' && url.includes('/api/show')) {
      return Promise.resolve({ ok: false, status: 404 });
    }
    capture.url = url;
    capture.opts = opts;
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ model: 'test-model', response: 'hi', done: true }),
      text: async () => JSON.stringify({ model: 'test-model', response: 'hi', done: true }),
    });
  });
}

describe('POST /api/inference/generate — behaviour contract', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    hostGate._resetForTests();
    delete process.env.REQUIRE_PROFILED_MODELS;
  });

  describe('exactly-once telemetry', () => {
    test('a successful request records exactly one inference', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' })
        .expect(200);

      // The single most important invariant for the extraction. Recording in
      // both the new executor and the old path is invisible in a diff and
      // silently corrupts cost and usage analytics.
      expect(recordInference).toHaveBeenCalledTimes(1);
      expect(recordInference.mock.calls[0][0].waits).toEqual({
        admissionMs: expect.any(Number), hostGateMs: expect.any(Number)
      });
      expect(logger.info).toHaveBeenCalledWith(
        '[InferenceProxy] route outcome',
        expect.objectContaining({
          outcomeCode: 'execution_succeeded',
          routeDecision: expect.objectContaining({
            actual: expect.objectContaining({ model: 'test-model', host: 'primary' })
          })
        })
      );
    });

    test('a failed request also records exactly one inference', async () => {
      fetch.mockImplementation((url) => {
        if (typeof url === 'string' && url.includes('/api/show')) {
          return Promise.resolve({ ok: false, status: 404 });
        }
        return Promise.reject(new Error('connection refused'));
      });

      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' });

      expect(recordInference).toHaveBeenCalledTimes(1);
      expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
        status: 'error',
        waits: { admissionMs: expect.any(Number), hostGateMs: expect.any(Number) }
      }));
    });

    test('a request rejected before dispatch records nothing', async () => {
      // Validation failures never reached Ollama, so they are not inferences.
      // An extraction that records on every entry would invent traffic.
      const response = await request(app)
        .post('/api/inference/generate')
        .send({ prompt: 'no model and no taskType' })
        .expect(400);

      expect(response.headers['x-agentx-route-outcome']).toBe('request_target_required');
      expect(recordInference).not.toHaveBeenCalled();
    });

    test('a route-policy rejection exposes one stable reason without inventing an inference', async () => {
      const response = await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello', host: 'http://not-allowlisted.invalid:11434' })
        .expect(400);

      expect(response.headers['x-agentx-route-outcome']).toBe('host_override_rejected');
      expect(recordInference).not.toHaveBeenCalled();
    });

    test('an internal pre-dispatch failure returns a stable outcome header without inventing an inference', async () => {
      ensureTaskModelOverridesLoaded.mockRejectedValueOnce(new Error('router config unavailable'));

      const response = await request(app)
        .post('/api/inference/generate')
        .send({ taskType: 'quick_chat', prompt: 'hello' })
        .expect(500);

      expect(response.body).toEqual({ status: 'error', message: 'router config unavailable' });
      expect(response.headers['x-agentx-route-outcome']).toBe('pre_dispatch_error');
      expect(recordInference).not.toHaveBeenCalled();
    });


    test('preserves a native quarantine code for direct judge callers before dispatch', async () => {
      const { beginInferenceAdmission } = require('../../src/services/inferenceAdmissionService');
      beginInferenceAdmission.mockRejectedValueOnce(Object.assign(new Error('Native recovery required'), {
        code: 'RUNTIME_INFERENCE_RECOVERY_REQUIRED', statusCode: 503
      }));
      const response = await request(app).post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' }).expect(503);
      expect(response.body).toMatchObject({ status: 'error', code: 'RUNTIME_INFERENCE_RECOVERY_REQUIRED' });
      expect(fetch.mock.calls.filter(([url]) => /\/api\/(chat|generate)$/.test(url))).toHaveLength(0);
    });

    test('a benchmark-claim dependency error preserves the established response envelope', async () => {
      hostPreferenceService.getByHost.mockRejectedValueOnce(new Error('claim store unavailable'));

      const response = await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' })
        .expect(503);

      expect(response.body).toEqual({
        status: 'error',
        code: 'BENCHMARK_CLAIM_ACTIVE',
        message: 'claim store unavailable',
        data: {
          host: 'http://primary:11434',
          batchId: null,
          lane: 'automated',
        },
      });
      expect(response.headers['x-agentx-route-outcome']).toBe('pre_dispatch_error');
      expect(recordInference).not.toHaveBeenCalled();
    });

    test('an Open hold returns actionable retry metadata without dispatching another model', async () => {
      const expiresAt = new Date(Date.now() + 60000);
      hostPreferenceService.getByHost.mockResolvedValueOnce({ sessionHold: {
        holdId: 'open-hold', owner: 'household/open', model: 'open-model', expiresAt
      } });
      const response = await request(app).post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' }).expect(503);
      expect(response.body).toMatchObject({ code: 'HOST_SESSION_HOLD_ACTIVE', data: {
        holdModel: 'open-model', holdExpiresAt: expiresAt.toISOString(), retryAfterMs: expect.any(Number)
      } });
      expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(response.headers['retry-after'])).toBe(Math.ceil(response.body.data.retryAfterMs / 1000));
      expect(recordInference).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    test('operator callers cannot replay a redacted claim identity as Benchmark capability', async () => {
      hostPreferenceService.getByHost.mockResolvedValueOnce({
        status: 'benchmarking',
        benchmarkClaim: {
          batchId: 'batch-secret',
          claimGeneration: 'generation-secret'
        }
      });
      const response = await request(app)
        .post('/api/inference/generate')
        .send({
          model: 'test-model',
          prompt: 'hello',
          callerDetail: 'benchmark-batch-secret',
          claimBatchId: 'batch-secret',
          claimGeneration: 'generation-secret'
        })
        .expect(503);
      expect(response.body.code).toBe('BENCHMARK_CLAIM_ACTIVE');
      expect(fetch).not.toHaveBeenCalled();
      expect(recordInference).not.toHaveBeenCalled();
    });

    test('telemetry carries the caller attribution the request supplied', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello', callerDetail: 'nestor/panel/ask' })
        .expect(200);

      expect(recordInference).toHaveBeenCalledWith(
        expect.objectContaining({ callerDetail: 'nestor/panel/ask' })
      );
    });

    test('telemetry carries a safe contract/outcome observation without response text', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' })
        .expect(200);

      const entry = recordInference.mock.calls[0][0];
      expect(entry.observability).toEqual(expect.objectContaining({
        contract: expect.objectContaining({ version: 'agentx.inference-contract.v1' }),
        outcome: expect.objectContaining({ visibleFinal: true, completed: true }),
      }));
      expect(entry.observability.outcome).not.toHaveProperty('content');
      expect(entry.observability.outcome).not.toHaveProperty('response');
      expect(entry.observability.contract).not.toHaveProperty('prompt');
    });
  });

  describe('host gate', () => {
    test('a non-stream request acquires and releases exactly one slot', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' })
        .expect(200);

      const entry = hostGate.stats().entries['http://primary:11434::test-model'];
      expect(entry.totalAcquired).toBe(1);
      expect(entry.totalReleased).toBe(1);
      // Leaking a slot starves every other caller for that (host, model).
      expect(entry.inFlight).toBe(0);
    });

    test('the direct lane skips semaphore admission but remains visible to the pre-claim drain', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .set('X-AgentX-Caller', 'benchmark-service')
        .send({
          model: 'test-model',
          prompt: 'hello',
          callerDetail: 'benchmark-batch-abc123',
          workItemId: 'benchmark-workload/abc123',
          workloadAdmissionId: 'workload-admission-abc123',
          workloadGeneration: 'workload-generation-abc123'
        })
        .expect(200);

      expect(recordInference.mock.calls[0][0]).toMatchObject({ consumerContract: 'benchmark-service-v1',
        workItemId: 'benchmark-workload/abc123',
        routeDecision: { attribution: { consumerContract: 'benchmark-service-v1', workItemId: 'benchmark-workload/abc123' } } });

      // Bench/profiler self-sequence per host, but passive tracking is required
      // so a claim snapshot cannot race a direct request already in flight.
      const entry = hostGate.stats().entries['http://primary:11434::test-model'];
      expect(entry).toMatchObject({
        totalAcquired: 0,
        totalTracked: 1,
        trackedInFlight: 0,
        inFlight: 0
      });
    });

    test('a benchmark-like callerDetail or request contract does not establish service identity', async () => {
      mockOllamaOk();
      await request(app).post('/api/inference/generate').send({
        model: 'test-model', prompt: 'hello', callerDetail: 'benchmark-batch-example',
        consumerContract: 'benchmark-service-v1'
      }).expect(200);
      expect(recordInference.mock.calls[0][0].consumerContract).toBeNull();
      expect(recordInference.mock.calls[0][0].routeDecision.attribution.consumerContract).toBeNull();
    });

    test.each([
      [true, 'benchmark-warmup', false, 1, 1],
      [false, 'benchmark-warmup', false, 1, undefined],
      [true, 'benchmark-batch-example', false, 1, undefined],
      [true, 'benchmark-warmup', true, 1, undefined],
      [true, 'benchmark-warmup', false, 64, 64],
    ])('only eligible Benchmark requests mark a warm-up (%s %s %s %s)', async (trusted, callerDetail, think, limit, expected) => {
      mockOllamaOk();
      let req = request(app).post('/api/inference/generate');
      if (trusted) req = req.set('X-AgentX-Caller', 'benchmark-service');
      await req.send({
        model: 'test-model', prompt: 'hello', callerDetail, think,
        options: { num_predict: limit }, consumerContract: 'benchmark-service-v1',
        ...(trusted ? {
          workItemId: 'benchmark-workload/abc123',
          workloadAdmissionId: 'workload-admission-abc123',
          workloadGeneration: 'workload-generation-abc123'
        } : {})
      }).expect(200);
      expect(recordInference.mock.calls[0][0].observability.warmupOutputTokens).toBe(expected);
    });

    test('preserves an internal Nestor consumer contract', async () => {
      mockOllamaOk();
      await request(app).post('/api/inference/generate')
        .set(require('../../src/services/nestorConsumerAttribution').internalNestorInferenceHeaders())
        .send({ model: 'test-model', prompt: 'hello' }).expect(200);
      expect(recordInference.mock.calls[0][0]).toMatchObject({ consumerContract: 'nestor-v1',
        routeDecision: { attribution: { consumerContract: 'nestor-v1' } } });
    });

    test('records the RAG service identity on generated search helpers', async () => {
      mockOllamaOk();
      await request(app).post('/api/inference/generate').set('X-AgentX-Caller', 'rag-service')
        .send({ model: 'test-model', prompt: 'synthetic search helper' }).expect(200);
      expect(recordInference.mock.calls[0][0]).toMatchObject({ consumerContract: 'rag-service-v1',
        routeDecision: { attribution: { consumerContract: 'rag-service-v1' } } });
    });

    test('forwards native tool schemas only for an admitted benchmark campaign', async () => {
      mockOllamaOk();
      const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
      await request(app)
        .post('/api/inference/generate')
        .set('X-AgentX-Caller', 'benchmark-service')
        .send({
          model: 'test-model',
          messages: [{ role: 'user', content: 'use a tool' }],
          tools,
          rawResponse: true,
          callerDetail: 'benchmark-batch-tool-qualification',
          workloadAdmissionId: 'workload-admission-tools',
          workloadGeneration: 'workload-generation-tools'
        })
        .expect(200);

      const chatCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/api/chat'));
      expect(JSON.parse(chatCall[1].body)).toMatchObject({ tools, stream: false });

      const denied = await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', messages: [], tools })
        .expect(403);
      expect(denied.body).toMatchObject({ code: 'INFERENCE_TOOLS_FORBIDDEN' });
    });

    test('the interactive lane KEEPS admission', async () => {
      mockOllamaOk();
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello', callerDetail: 'chat-playground' })
        .expect(200);

      // Load-bearing: skipping this would let interactive callers cut in line
      // on a cron job mid-call and force model swaps.
      const entry = hostGate.stats().entries['http://primary:11434::test-model'];
      expect(entry.totalAcquired).toBe(1);
      expect(entry.inFlight).toBe(0);
    });
  });

  describe('cancellation', () => {
    test('a non-stream request passes an abort signal to the upstream call', async () => {
      const capture = {};
      mockOllamaOk(capture);
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hello' })
        .expect(200);

      // Without a signal there is no way to stop a hung generation, and the
      // timeout path in inferenceTimeout.api.test.js depends on this wiring.
      expect(capture.opts.signal).toBeDefined();
    });
  });

  describe('request shape', () => {
    test('messages route to /api/chat and prompt routes to /api/generate', async () => {
      const chat = {};
      mockOllamaOk(chat);
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] })
        .expect(200);
      expect(chat.url).toContain('/api/chat');

      jest.clearAllMocks();
      hostGate._resetForTests();
      const generate = {};
      mockOllamaOk(generate);
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hi' })
        .expect(200);
      expect(generate.url).toContain('/api/generate');
    });

    test('caller-supplied options survive to the upstream payload', async () => {
      const capture = {};
      mockOllamaOk(capture);
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model', prompt: 'hi', options: { num_ctx: 8192, temperature: 0.2 } })
        .expect(200);

      // Explicit caller options always win — benchmark and profiler sweeps
      // depend on getting exactly what they asked for.
      const payload = JSON.parse(capture.opts.body);
      expect(payload.options.num_ctx).toBe(8192);
      expect(payload.options.temperature).toBe(0.2);
    });

    test('a structured-output format reaches the upstream payload only when supplied', async () => {
      const capture = {};
      mockOllamaOk(capture);
      const format = { type: 'string', enum: ['YES', 'NO'] };
      await request(app).post('/api/inference/generate').send({ model: 'test-model', prompt: 'hi', format }).expect(200);
      expect(JSON.parse(capture.opts.body).format).toEqual(format);

      mockOllamaOk(capture);
      await request(app).post('/api/inference/generate').send({ model: 'test-model', prompt: 'hi' }).expect(200);
      expect(JSON.parse(capture.opts.body)).not.toHaveProperty('format');
    });

    test('both required-field validations reject before any upstream call', async () => {
      await request(app)
        .post('/api/inference/generate')
        .send({ model: 'test-model' })
        .expect(400);
      await request(app)
        .post('/api/inference/generate')
        .send({ prompt: 'hi' })
        .expect(400);

      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

describe('RouteDecision attribution is populated', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    hostGate._resetForTests();
    delete process.env.REQUIRE_PROFILED_MODELS;
  });

  test('every recorded attempt carries a RouteDecision v1', async () => {
    // The gap this closes: the contract shipped with a schema field nothing
    // populated. 403 production calls over 24h carried zero decisions, so lane
    // alerting had an empty field to read. A shape assertion is not enough —
    // this asserts the field is actually present on the telemetry row.
    mockOllamaOk();
    const response = await request(app)
      .post('/api/inference/generate')
      .send({ model: 'test-model', prompt: 'hello', callerDetail: 'nestor/panel/ask' })
      .expect(200);

    const entry = recordInference.mock.calls[0][0];
    expect(entry.routeDecision).toBeTruthy();
    expect(entry.routeDecision.decisionVersion).toBe(1);
    expect(entry.routeDecision.attribution).toMatchObject({
      caller: 'proxy',
      callerDetail: 'nestor/panel/ask',
    });
    expect(entry.routeDecision.selected.model).toBe('test-model');
    expect(entry.routeDecision.selectionSource).toBe('model_router');
    expect(entry.routeDecision.policy).toMatchObject({
      requested: 'nestor',
      effective: 'nestor',
      lane: 'interactive',
      downgraded: false,
    });
    expect(entry.routeDecision.outcome).toEqual({
      stage: 'execution',
      code: 'execution_succeeded',
      reasonCode: null,
    });
    expect(entry.routeDecision.fallbackUsed).toBe(false);
    expect(response.headers['x-agentx-route-outcome']).toBe('execution_succeeded');
  });

  test('a fallback ladder rung is marked degraded in headers, body and telemetry', async () => {
    getModelForTask.mockReturnValue({
      model: 'task-model', host: 'primary', url: 'http://primary:11434'
    });
    const degraded = {
      degraded: true,
      fallbackFrom: { model: 'task-model', host: 'primary' },
      fallbackTo: { model: 'small-model', host: 'tertiary' },
      reason: 'host_down',
      rung: 1,
    };
    getAdvisoryModelForTask.mockResolvedValue({
      model: 'small-model',
      host: 'tertiary',
      url: 'http://tertiary:11434',
      source: 'task_fallback_ladder',
      reason: 'primary unavailable',
      recommendation: null,
      degraded,
    });
    const capture = {};
    mockOllamaOk(capture);

    const response = await request(app)
      .post('/api/inference/generate')
      .send({ taskType: 'quick_chat', prompt: 'hello' })
      .expect(200);

    expect(capture.url).toBe('http://tertiary:11434/api/generate');
    expect(response.headers).toMatchObject({
      'x-agentx-degraded': 'true',
      'x-agentx-degraded-reason': 'host_down',
      'x-agentx-degraded-primary-model': 'task-model',
      'x-agentx-degraded-actual-model': 'small-model',
      'x-routing-source': 'task_fallback_ladder',
    });
    expect(response.body.agentx_routing).toEqual({
      degraded: true,
      fallbackFrom: { model: 'task-model', host: 'primary' },
      fallbackTo: { model: 'small-model', host: 'tertiary' },
      reason: 'host_down',
    });
    const entry = recordInference.mock.calls[0][0];
    expect(entry).toMatchObject({ fallbackUsed: true, fallbackReason: 'task_fallback_host_down' });
    expect(entry.routeDecision).toMatchObject({
      selectionSource: 'task_fallback_ladder',
      fallbackUsed: true,
      fallbackReason: 'task_fallback_host_down',
      degraded: true,
    });
  });

  test('a light task refused by a claim before dispatch is sent to the next rung once', async () => {
    getModelForTask.mockReturnValue({ model: 'task-model', host: 'primary', url: 'http://primary:11434' });
    getAdvisoryModelForTask.mockResolvedValue({
      model: 'task-model', host: 'primary', url: 'http://primary:11434', source: 'scheduler', recommendation: null,
    });
    hostPreferenceService.getByHost.mockImplementation(async (hostUrl) => (hostUrl === 'http://primary:11434'
      ? { hostUrl, status: 'benchmarking', benchmarkClaim: { batchId: 'batch-1' } } : null));
    fallbackAfterRefusal.mockResolvedValueOnce({
      model: 'small-model', host: 'tertiary', url: 'http://tertiary:11434', source: 'task_fallback_ladder',
      recommendation: null,
      degraded: { degraded: true, fallbackFrom: { model: 'task-model', host: 'primary' },
        fallbackTo: { model: 'small-model', host: 'tertiary' }, reason: 'dispatch_refused', rung: 1 },
    });
    const capture = {};
    mockOllamaOk(capture);

    const response = await request(app)
      .post('/api/inference/generate')
      .send({ taskType: 'quick_chat', prompt: 'hello' })
      .expect(200);

    expect(fallbackAfterRefusal).toHaveBeenCalledTimes(1);
    expect(fallbackAfterRefusal).toHaveBeenCalledWith('quick_chat',
      { model: 'task-model', host: 'primary', url: 'http://primary:11434', degraded: null });
    expect(capture.url).toBe('http://tertiary:11434/api/generate');
    expect(response.headers['x-agentx-degraded-reason']).toBe('dispatch_refused');
    expect(response.body.agentx_routing).toMatchObject({ degraded: true, reason: 'dispatch_refused' });
    hostPreferenceService.getByHost.mockImplementation(async () => null);
  });

  test('a strict task whose only host is claimed gets the busy refusal, never a dispatch', async () => {
    getModelForTask.mockReturnValue({ model: 'task-model', host: 'primary', url: 'http://primary:11434' });
    getAdvisoryModelForTask.mockResolvedValue({
      model: 'task-model', host: null, url: null, source: 'scheduler-blocked',
      reason: 'task-model is only installed on primary, which is held by an active benchmark claim',
      recommendation: { blockedByBenchmarkClaim: true },
    });
    mockOllamaOk();

    const response = await request(app)
      .post('/api/inference/generate')
      .send({ taskType: 'analysis', messages: [{ role: 'user', content: 'hello' }] })
      .expect(503);

    expect(response.body).toMatchObject({
      status: 'error',
      code: 'NO_UNCLAIMED_OLLAMA_HOST',
      message: expect.stringContaining('held by an active benchmark claim'),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();
  });

  test('a strict task refused by runtime admission answers with the refusal code, not a 500', async () => {
    const { beginInferenceAdmission } = require('../../src/services/inferenceAdmissionService');
    getModelForTask.mockReturnValue({ model: 'task-model', host: 'primary', url: 'http://primary:11434' });
    getAdvisoryModelForTask.mockResolvedValue({
      model: 'task-model', host: 'primary', url: 'http://primary:11434', source: 'scheduler', recommendation: null,
    });
    beginInferenceAdmission.mockRejectedValueOnce(Object.assign(
      new Error('maintenance, workload, UNKNOWN inference, or incompatible residency blocks inference on this host'),
      { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', statusCode: 503 }
    ));
    mockOllamaOk();

    const response = await request(app)
      .post('/api/inference/generate')
      .send({ taskType: 'deep_reasoning', messages: [{ role: 'user', content: 'hello' }] })
      .expect(503);

    expect(response.body).toMatchObject({
      status: 'error',
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED',
      message: expect.stringContaining('blocks inference on this host'),
    });
    expect(response.headers['x-agentx-route-outcome']).not.toBe('response_processing_error');
    expect(fetch.mock.calls.filter(([url]) => /\/api\/(chat|generate)$/.test(url))).toHaveLength(0);
    // Strict: the ladder is consulted and has no rung for this task.
    expect(fallbackAfterRefusal).toHaveBeenCalledTimes(1);
  });

  test('an explicit model or a failure after dispatch is never sent to another rung', async () => {
    fetch.mockImplementation((url) => (String(url).includes('/api/show')
      ? Promise.resolve({ ok: false, status: 404 })
      : Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', type: 'system' }))));
    getModelForTask.mockReturnValue({ model: 'task-model', host: 'primary', url: 'http://primary:11434' });
    getAdvisoryModelForTask.mockResolvedValue({ model: 'task-model', host: 'primary', url: 'http://primary:11434', source: 'scheduler' });

    await request(app).post('/api/inference/generate').send({ taskType: 'quick_chat', prompt: 'hello' }).expect(502);
    hostPreferenceService.getByHost.mockImplementation(async (hostUrl) => ({ hostUrl, status: 'benchmarking', benchmarkClaim: { batchId: 'b' } }));
    await request(app).post('/api/inference/generate').send({ taskType: 'quick_chat', model: 'test-model', prompt: 'hello' }).expect(503);
    hostPreferenceService.getByHost.mockImplementation(async () => null);
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();
  });

  test('task routing records the already-selected advisory source without changing the target', async () => {
    getModelForTask.mockReturnValue({
      model: 'task-model', host: 'primary', url: 'http://primary:11434'
    });
    getAdvisoryModelForTask.mockResolvedValue({
      model: 'task-model',
      host: 'primary',
      url: 'http://primary:11434',
      source: 'scheduler',
      reason: 'model already loaded',
      recommendation: null,
    });
    mockOllamaOk();

    const response = await request(app)
      .post('/api/inference/generate')
      .send({ taskType: 'quick_chat', prompt: 'hello' })
      .expect(200);

    const entry = recordInference.mock.calls[0][0];
    expect(entry.routeDecision).toMatchObject({
      selectionSource: 'scheduler',
      intent: { taskType: 'quick_chat', mode: 'explicit_task' },
      selected: { model: 'task-model', host: 'primary', hostUrl: 'http://primary:11434' },
      outcome: { stage: 'execution', code: 'execution_succeeded' },
    });
    expect(response.headers).toMatchObject({
      'x-agentx-route-outcome': 'execution_succeeded',
      'x-routing-source': 'scheduler',
    });
  });

  test('a failed attempt is attributed too, not just successful ones', async () => {
    fetch.mockImplementation((url) => {
      if (typeof url === 'string' && url.includes('/api/show')) {
        return Promise.resolve({ ok: false, status: 404 });
      }
      return Promise.reject(new Error('connection refused'));
    });

    await request(app)
      .post('/api/inference/generate')
      .send({ model: 'test-model', prompt: 'hello' });

      // Failures are exactly the rows an alerting surface most needs attributed.
      const entry = recordInference.mock.calls[0][0];
      expect(entry.routeDecision?.decisionVersion).toBe(1);
      expect(entry.routeDecision.outcome).toEqual(expect.objectContaining({
        code: 'upstream_error', reasonCode: 'connection_failure'
      }));
    });

  test('the decision carries no prompt or response payload', async () => {
    const secret = 'ROUTE_SECRET_FIXTURE_83af';
    mockOllamaOk();
    await request(app)
      .post('/api/inference/generate')
      .send({
        model: 'test-model',
        messages: [{ role: 'user', content: secret }],
        system: secret,
        keep_alive: secret,
        options: { stop: [secret], temperature: 0.2 },
      })
      .expect(200);

    // 30-day retention on inferencelogs — a leak here would quietly build a
    // transcript archive. buildRouteDecision enforces this, and persisting it
    // per request is exactly when that guarantee has to hold.
    const entry = recordInference.mock.calls[0][0];
    expect(JSON.stringify(entry.routeDecision)).not.toContain(secret);
    expect(JSON.stringify(entry.routingTrace)).not.toContain(secret);
    expect(entry.routingTrace.request.summary).toMatchObject({
      mode: 'chat',
      messageCount: 1,
      messageShape: [{ index: 0, role: 'user', chars: secret.length }],
    });
    expect(entry.routingTrace.ollama).not.toHaveProperty('options');
    expect(entry.routingTrace.ollama).not.toHaveProperty('think');
    expect(entry.routingTrace.ollama).not.toHaveProperty('keepAlive');
    expect(entry.routingTrace.ollama.optionsFingerprint).toMatch(/^[a-f0-9]{16}$/);
  });
});

describe('a Benchmark workload on a shared or reserved pinned host (#901)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  const mongoose = require('mongoose');
  const { workloadSharesHost } = require('../../src/services/runtimeWorkloadAdmission');
  const pin = { hostUrl: 'http://primary:11434', pinnedModels: [
    { model: 'pinned-model', contextSize: 196608, keepAlive: -1, autoRestore: true }
  ] };
  const judge = model => request(app)
    .post('/api/inference/generate')
    .set('X-AgentX-Caller', 'benchmark-service')
    .send({ model, prompt: 'score this', callerDetail: 'benchmark-judge',
      workloadAdmissionId: 'workload-admission-judge', workloadGeneration: 'workload-generation-judge' });

  beforeEach(() => {
    jest.clearAllMocks();
    hostGate._resetForTests();
    hostPreferenceService.getByHost.mockResolvedValue(pin);
    // The guard only asks the database when it is connected.
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
  });
  afterEach(() => {
    delete mongoose.connection.readyState;
    hostPreferenceService.getByHost.mockResolvedValue(null);
  });

  test('a judge that is not the pin is refused before it can evict the pin', async () => {
    mockOllamaOk();
    workloadSharesHost.mockResolvedValueOnce(true);
    const res = await judge('other-judge').expect(409);
    expect(res.body).toMatchObject({ code: 'HOST_PIN_MISMATCH' });
    expect(workloadSharesHost).toHaveBeenCalledWith({ id: 'workload-admission-judge',
      generation: 'workload-generation-judge', host: 'http://primary:11434' });
    expect(fetch.mock.calls.some(([url]) => /\/api\/(chat|generate)$/.test(url))).toBe(false);
  });

  test('the pinned judge runs with the pin load options', async () => {
    const capture = {};
    mockOllamaOk(capture);
    workloadSharesHost.mockResolvedValueOnce(true);
    await judge('pinned-model').expect(200);
    expect(JSON.parse(capture.opts.body).options).toMatchObject({ num_ctx: 196608 });
  });

  test.each(['benchmark-judge', 'benchmark-decomposed-judge',
    'benchmark-ref-keypoint', 'benchmark-ref-contradictions', 'benchmark-ref-overall'])(
    'a reserved %s keeps the exact pinned runner without changing its scoring controls', async callerDetail => {
      const capture = {};
      mockOllamaOk(capture);
      workloadSharesHost.mockResolvedValueOnce(false);
      const lookup = jest.spyOn(require('../../src/services/pinThreadLookup'), 'pinRunnerOptions')
        .mockResolvedValueOnce({ draftNumPredict: 3, keepAlive: -1 });
      const options = { num_ctx: 196608, num_predict: 800, seed: 7, temperature: 0.1 };
      try {
        await request(app).post('/api/inference/generate').set('X-AgentX-Caller', 'benchmark-service')
          .send({ model: 'pinned-model', prompt: 'score this', callerDetail, options, think: true,
            workloadAdmissionId: 'workload-admission-judge', workloadGeneration: 'workload-generation-judge' })
          .expect(200);
        expect(lookup).toHaveBeenCalledWith(pin.hostUrl, 'pinned-model', { judgeContext: options.num_ctx });
        expect(JSON.parse(capture.opts.body)).toMatchObject({
          model: 'pinned-model', keep_alive: -1, options: { ...options, draft_num_predict: 3 }
        });
      } finally {
        lookup.mockRestore();
      }
    }
  );

  test('a host the workload reserves remains owned by the workload', async () => {
    mockOllamaOk();
    workloadSharesHost.mockResolvedValueOnce(false);
    await judge('other-judge').expect(200);
  });
});

// #1719: pre-dispatch identity guard. Uses the existing HTTP/executor fixtures.
describe('guarded subagent_background_lookup', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  const hostUrl = 'http://primary:11434';
  const model = 'test-model';
  const taskType = 'subagent_background_lookup';
  const pin = { hostUrl, pinnedModels: [{ model, contextSize: 4096, keepAlive: -1, autoRestore: true }] };
  const input = () => ({ taskType, prompt: 'hello', options: { num_predict: 64, temperature: 0 }, stream: false,
    allowCrossModelFallback: false,
    backgroundLookupExpectation: { version: 1, hostKey: 'primary', hostUrl, model, contextSize: 4096 } });
  const upstream = () => fetch.mock.calls.filter(([url]) => /\/api\/(chat|generate)$/.test(String(url)));
  const send = body => request(app).post('/api/inference/generate').send(body);

  beforeEach(() => {
    jest.clearAllMocks();
    hostGate._resetForTests();
    delete process.env.REQUIRE_PROFILED_MODELS;
    getModelForTask.mockReturnValue({ model, host: 'primary', url: hostUrl });
    getAdvisoryModelForTask.mockResolvedValue({ model, host: 'primary', url: hostUrl, source: 'configured_host' });
    hostPreferenceService.getByHost.mockResolvedValue(pin);
    mockOllamaOk();
  });
  afterEach(() => { hostPreferenceService.getByHost.mockResolvedValue(null); });

  test('requires a guard before selecting any route', async () => {
    const body = input();
    delete body.backgroundLookupExpectation;
    const result = await send(body).expect(400);
    expect(result.body.code).toBe('BACKGROUND_LOOKUP_EXPECTATION_REQUIRED');
    expect(getAdvisoryModelForTask).not.toHaveBeenCalled();
    expect(upstream()).toHaveLength(0);
  });
  test.each([{ execution: { source: 'openclaw', mode: 'agent', agentId: 'main' } },
    { model: 'other-model' }, { host: 'primary' }, { allowCrossModelFallback: true },
    { think: true }, { thinkingMode: 'high' }, { thinking_mode: 'high' }])
  ('refuses an explicit override before dispatch: %j', async extra => {
    const result = await send({ ...input(), ...extra }).expect(400);
    expect(result.body.code).toBe('BACKGROUND_LOOKUP_OVERRIDE_FORBIDDEN');
    expect(getAdvisoryModelForTask).not.toHaveBeenCalled();
    expect(upstream()).toHaveLength(0);
  });
  test('a changed route cannot dispatch to the principal after preflight', async () => {
    getAdvisoryModelForTask.mockResolvedValueOnce({ model: 'big', host: 'secondary', url: 'http://secondary:11434', source: 'configured_host' });
    const result = await send(input()).expect(409);
    expect(result.body.code).toBe('BACKGROUND_LOOKUP_ROUTE_MISMATCH');
    expect(result.headers['x-agentx-route-outcome']).toBe('background_lookup_guard_rejected');
    expect(upstream()).toHaveLength(0);
    expect(require('../../src/services/inferenceAdmissionService').beginInferenceAdmission).not.toHaveBeenCalled();
  });
  test('an absent pin is refused before generation', async () => {
    hostPreferenceService.getByHost.mockResolvedValue(null);
    const result = await send(input()).expect(409);
    expect(result.body.code).toBe('BACKGROUND_LOOKUP_CONTEXT_MISMATCH');
    expect(upstream()).toHaveLength(0);
  });
  test('a changed pin cannot dispatch', async () => {
    hostPreferenceService.getByHost.mockResolvedValue({ hostUrl, pinnedModels: [{ model, contextSize: 8192, keepAlive: -1 }] });
    const result = await send(input()).expect(409);
    expect(result.body.code).toBe('BACKGROUND_LOOKUP_CONTEXT_MISMATCH');
    expect(upstream()).toHaveLength(0);
  });
  test('the exact fixed target and pin dispatch once with a guard receipt', async () => {
    const result = await send(input()).expect(200);
    expect(result.headers['x-agentx-background-lookup-guard']).toBe('1');
    expect(result.headers['x-routed-host']).toBe(hostUrl);
    expect(result.headers['x-resolved-model']).toBe(model);
    expect(result.headers['x-agentx-context-window']).toBe('4096');
    expect(upstream()).toHaveLength(1);
    const [url, opts] = upstream()[0];
    expect(url).toBe(`${hostUrl}/api/generate`);
    expect(JSON.parse(opts.body).options).toMatchObject({ num_ctx: 4096, num_predict: 64 });
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();
  });
  test('the bounded pilot can consume the normalized HTTP reply and actual routing headers', async () => {
    const { lookup } = require('../../../integrations/background-lookup/lookup.cjs');
    const config = { status: 'success', data: { backgroundLookupGuardVersion: 1,
      hosts: { primary: hostUrl, other: 'http://other:11434' },
      taskModels: { [taskType]: { host: 'primary', model }, daily_operator: { host: 'other' } } } };
    const response = JSON.stringify({ evidence: [{ sourceId: 'one', quote: 'found' }] });
    fetch.mockImplementation(async url => url.endsWith('/api/show') ? { ok: false, status: 404 } : {
      ok: true, status: 200, headers: { get: () => 'application/json' },
      json: async () => ({ model, response, done: true }),
      text: async () => JSON.stringify({ model, response, done: true }),
    });
    const fetchImpl = async (url, opts) => {
      if (url.endsWith('/api/router/config')) return Response.json(config);
      expect(url).toBe('http://core/api/inference/generate');
      const res = await send(JSON.parse(opts.body));
      return Response.json(res.body, { status: res.status, headers: res.headers });
    };
    const result = await lookup({ question: 'Which word?', sources: [{ id: 'one', text: 'found it' }] }, {
      core: 'http://core', expectedHost: 'primary', expectedModel: model, expectedContext: 4096,
      parentId: 'parent', fetchImpl,
    });
    expect(result.evidence).toEqual([{ sourceId: 'one', quote: 'found' }]);
    expect(upstream()).toHaveLength(1);
  });
  test('native admission refusal never invokes the task fallback ladder', async () => {
    const { beginInferenceAdmission } = require('../../src/services/inferenceAdmissionService');
    beginInferenceAdmission.mockRejectedValueOnce(Object.assign(new Error('Native recovery required'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', statusCode: 503
    }));
    await send(input()).expect(503);
    expect(upstream()).toHaveLength(0);
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();
  });
});
