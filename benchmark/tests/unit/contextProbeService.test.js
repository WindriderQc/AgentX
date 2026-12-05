'use strict';

jest.mock('../../src/services/ollamaVramService', () => ({
  getHostVram: jest.fn().mockResolvedValue({
    ok: true,
    memoryUsedMiBTotal: 12000,
    memoryTotalMiBTotal: 24576
  })
}));
jest.mock('../../src/clients/ollamaClient', () => ({
  showModel: jest.fn(),
  generate: jest.fn(),
  listRunning: jest.fn()
}));
jest.mock('../../src/services/contextProbePayload', () => ({
  generateFillPrompt: jest.fn((estimatedTokens) => ({ prompt: 'fill prompt', estimatedTokens }))
}));
jest.mock('../../src/services/modelContextProfileService', () => ({
  updateFromProbeSnapshot: jest.fn().mockResolvedValue({ recommendationStatus: 'verified' }),
  invalidateIfSnapshot: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
  getByIdentityForAuthority: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/services/benchmark/benchmarkAuthorityReconciliation', () => ({
  prepareProfilerAuthorityWrite: jest.fn().mockResolvedValue({
    _id: 'context-journal-1',
    details: {
      snapshotId: 'context-snapshot-1',
      authorityWriteId: 'context-write-1',
      modelName: 'gemma4:26b',
      hostUrl: 'http://192.0.2.66:11434',
      artifactDigest: 'sha256:exact',
      runtimeFingerprint: 'runtime-a'
    }
  }),
  completeProfilerAuthorityWrite: jest.fn().mockResolvedValue({ publicationReceipt: { state: 'authoritative' } })
}));
jest.mock('../../src/services/profiler/artifactIdentityService', () => ({
  identitiesMatch: jest.fn((left, right) => (
    left?.digest === right?.digest && left?.runtimeFingerprint === right?.runtimeFingerprint
  )),
  resolveArtifactIdentity: jest.fn()
}));
jest.mock('../../src/helpers/ollamaModelIdentity', () => ({
  isSameOllamaModel: jest.fn((left, right) => left === right)
}));
jest.mock('../../src/helpers/ollamaHostConfig', () => ({
  normalizeHostUrl: jest.fn((hostUrl) => hostUrl),
  getConfiguredHosts: jest.fn(() => []),
  getHostResidency: jest.fn(() => 'gpu')
}));
jest.mock('../../src/services/modelContextResolver', () => ({
  normalizeModelName: jest.fn((name) => String(name || '').replace(/:latest$/i, '')),
  resolveModelNumCtxDetails: jest.fn().mockResolvedValue({ num_ctx: 8192, source: 'modelfile' })
}));
jest.mock('../../models/ModelProfile', () => ({
  findOne: jest.fn()
}));
jest.mock('../../models/ModelContextProbeSnapshot', () => ({
  create: jest.fn(),
  deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 })
}));
jest.mock('../../config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));

const ModelContextProbeSnapshot = require('../../models/ModelContextProbeSnapshot');
const ollamaClient = require('../../src/clients/ollamaClient');
const modelContextProfileService = require('../../src/services/modelContextProfileService');
const authorityReconciliation = require('../../src/services/benchmark/benchmarkAuthorityReconciliation');
const artifactIdentityService = require('../../src/services/profiler/artifactIdentityService');
const hostConfig = require('../../src/helpers/ollamaHostConfig');
const contextProbeService = require('../../src/services/contextProbeService');

const ARTIFACT = {
  model: 'gemma4:26b',
  hostId: 'host-gamma',
  hostUrl: 'http://192.0.2.66:11434',
  digest: 'sha256:exact',
  runtimeFingerprint: 'runtime-a',
  registryQualified: true
};

function buildSnapshotDoc(data) {
  return {
    ...data,
    toObject() {
      return { ...data };
    }
  };
}

describe('contextProbeService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    hostConfig.getHostResidency.mockReturnValue('gpu');
    artifactIdentityService.resolveArtifactIdentity.mockResolvedValue(ARTIFACT);
    modelContextProfileService.updateFromProbeSnapshot.mockResolvedValue({ recommendationStatus: 'verified' });
    ModelContextProbeSnapshot.create.mockImplementation(async (data) => {
      const value = Array.isArray(data) ? data[0] : data;
      const doc = buildSnapshotDoc(value);
      return Array.isArray(data) ? [doc] : doc;
    });
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 262144
      }
    });
    ollamaClient.listRunning.mockImplementation(async (_hostUrl) => ({
      models: [{
        name: 'gemma4:26b',
        model: 'gemma4:26b',
        size: 100,
        size_vram: 100,
        context_length: 262144
      }]
    }));
  });

  test('rejects an explicit metadata host before any Ollama context probe call', async () => {
    await expect(contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://169.254.169.254:11434',
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1'
    })).rejects.toMatchObject({ code: 'OLLAMA_TARGET_REJECTED', statusCode: 400 });

    expect(ollamaClient.showModel).not.toHaveBeenCalled();
    expect(ollamaClient.generate).not.toHaveBeenCalled();
    expect(ollamaClient.listRunning).not.toHaveBeenCalled();
  });

  it('allows a seven-minute client budget for full-window context probes', () => {
    const previousTimeout = process.env.CONTEXT_PROBE_TIMEOUT_MS;
    delete process.env.CONTEXT_PROBE_TIMEOUT_MS;
    try {
      expect(contextProbeService.getConfig().timeoutMs).toBe(420000);
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.CONTEXT_PROBE_TIMEOUT_MS;
      } else {
        process.env.CONTEXT_PROBE_TIMEOUT_MS = previousTimeout;
      }
    }
  });

  it('builds coarse candidates up to 256k and preserves a non-power upper bound', () => {
    expect(contextProbeService._internal.buildCoarseCandidates(2048, 262144)).toEqual([
      2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144
    ]);
    expect(contextProbeService._internal.buildCoarseCandidates(2048, 200000)).toEqual([
      2048, 4096, 8192, 16384, 32768, 65536, 131072, 200000
    ]);
  });

  it('builds staged refinement increments from the coarse bracket', () => {
    expect(contextProbeService._internal.buildRefinementStages(131072, 262144, 2048)).toEqual([
      32768, 16384, 8192, 4096, 2048
    ]);
  });

  describe('search bounds for large contexts', () => {
    const normalLimit = 262144;
    const modelMax = 270336;
    const { generateFillPrompt } = require('../../src/services/contextProbePayload');
    let originalLimit;
    let allocations;
    beforeEach(() => {
      originalLimit = process.env.CONTEXT_PROBE_MAX_CTX;
      delete process.env.CONTEXT_PROBE_MAX_CTX;
      allocations = [];
      ollamaClient.showModel.mockResolvedValue({ model_info: {
        'vision.context_length': 8192, 'general.architecture': 'generator', 'generator.context_length': modelMax
      } });
      ollamaClient.generate.mockImplementation(async (_host, body) => {
        const ctx = body.options.num_ctx;
        const short = generateFillPrompt.mock.calls.at(-1)[0] === 64;
        allocations.push({ ctx, short });
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: short ? 80 : Math.floor(ctx * .8) };
      });
      ollamaClient.listRunning.mockImplementation(async () => {
        const ctx = allocations.at(-1)?.ctx;
        return { models: ctx ? [{ name: ARTIFACT.model, context_length: ctx,
          size: 100, size_vram: ctx > 266240 ? 99 : 100 }] : [] };
      });
    });
    afterEach(() => {
      if (originalLimit === undefined) delete process.env.CONTEXT_PROBE_MAX_CTX;
      else process.env.CONTEXT_PROBE_MAX_CTX = originalLimit;
    });
    const probe = (profileDepth, extra = {}) => contextProbeService.probeModelContext(ARTIFACT.model, {
      hostUrl: ARTIFACT.hostUrl, artifactIdentity: ARTIFACT, acknowledgeMaintenance: true,
      workloadId: 'context-search-test', profileDepth, candidateRepeats: 5, ...extra
    });

    it('extends Full to the language model limit, screens spill and retains all five filled samples at a pass', async () => {
      const onProgress = jest.fn();
      const result = await probe('full', { onProgress });
      expect(result).toMatchObject({ testedNumCtx: 266240, searchUpperBound: modelMax,
        searchLimitSource: 'model', ceilingFailureKind: 'capacity' });
      expect(allocations.filter(a => a.ctx === modelMax)).toEqual([{ ctx: modelMax, short: true }]);
      expect(allocations.filter(a => a.ctx === 266240).map(a => a.short)).toEqual([true, false, false, false, false, false]);
      const pass = result.steps.find(step => step.numCtx === 266240);
      expect(pass.samples).toHaveLength(5);
      expect(pass.samples.every(sample => sample.passed && !sample.placementOnly)).toBe(true);
      expect(result.steps.find(step => step.numCtx === modelMax)).toMatchObject({
        placementOnly: true, passed: false, degradationPct: null, tokensPerSec: null,
        tokensPerSecMin: null, tokensPerSecMax: null, reason: 'GPU placement check: 99 of 100 bytes in VRAM',
        samples: [expect.objectContaining({ placementOnly: true, gpuSizeTotal: 100, gpuSizeVram: 99, tokensPerSec: 64 })]
      });
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ type: 'step', numCtx: modelMax,
        placementOnly: true, requestSucceeded: true, gpuSizeVram: 99, gpuSizeTotal: 100, tokensPerSec: null }));
    });

    it.each([
      ['standard', undefined, undefined, normalLimit, 'default'],
      ['full', 131072, undefined, 131072, 'configured'],
      ['full', 65536, 32768, 32768, 'configured']
    ])('keeps the %s budget (environment %s, request %s)', async (depth, env, request, limit, source) => {
      if (env) process.env.CONTEXT_PROBE_MAX_CTX = String(env);
      const result = await probe(depth, { maxCtx: request });
      expect(result).toMatchObject({ searchUpperBound: limit, searchLimitSource: source, testedNumCtx: limit });
      expect(allocations.every(a => a.ctx <= limit)).toBe(true);
    });

    it('stops dispatch after an unresolved placement request', async () => {
      const measure = ollamaClient.generate.getMockImplementation();
      const lost = Object.assign(Error('terminal receipt lost'), { retainAdmission: true });
      ollamaClient.generate.mockImplementation((host, body) => {
        if (body.options.num_ctx > normalLimit) throw lost;
        return measure(host, body);
      });
      await expect(probe('full')).rejects.toBe(lost);
      const above = ollamaClient.generate.mock.calls.filter(([, body]) => body.options.num_ctx > normalLimit);
      expect(above).toHaveLength(1);
      expect(generateFillPrompt.mock.calls.at(-1)[0]).toBe(64);
      expect(modelContextProfileService.updateFromProbeSnapshot).not.toHaveBeenCalled();
    });

    it('uses the ordinary budget when Full has no declared window', async () => {
      ollamaClient.showModel.mockResolvedValue({ model_info: {} });
      const result = await probe('full');
      expect(result).toMatchObject({ testedNumCtx: normalLimit, searchLimitSource: 'default' });
    });

    it('keeps the explicit CPU budget for a Full run', async () => {
      hostConfig.getHostResidency.mockReturnValue('cpu');
      ollamaClient.listRunning.mockImplementation(async () => ({ models: [{
        name: ARTIFACT.model, context_length: allocations.at(-1)?.ctx, size: 100, size_vram: 0
      }] }));
      const result = await probe('full', require('../../src/services/probePlacement').cpuProbeLimits(ARTIFACT.hostUrl));
      expect(result).toMatchObject({ testedNumCtx: 32768, searchUpperBound: 32768, searchLimitSource: 'configured' });
    });
  });

  it('keeps slower long-context decode as performance evidence and verifies the full window', async () => {
    const callOrder = [];
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      const numCtx = payload.options.num_ctx;
      callOrder.push(numCtx);
      if (numCtx === 2048) {
        return { eval_count: 60, eval_duration: 1e9, prompt_eval_count: 1600 };
      }
      return {
        eval_count: 64,
        eval_duration: numCtx <= 196608 ? 2e9 : 4e9,
        prompt_eval_count: Math.floor(numCtx * 0.8)
      };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1'
    });

    expect(result.testedNumCtx).toBe(262144);
    expect(modelContextProfileService.updateFromProbeSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        modelName: 'gemma4:26b',
        hostUrl: 'http://192.0.2.66:11434',
        testedNumCtx: 262144,
        status: 'completed'
      }),
      expect.objectContaining({ assertAuthorityActive: expect.any(Function) })
    );
    expect(result.modelTheoreticalMax).toBe(262144);
    expect(result.steps.map((step) => step.numCtx)).toEqual(expect.arrayContaining([
      131072,
      262144
    ]));
    const maximumStep = result.steps.find((step) => step.numCtx === 262144);
    expect(maximumStep).toMatchObject({
      repetitionCount: 2,
      tokensPerSecStdDev: expect.any(Number),
      tokensPerSecCvPct: expect.any(Number),
      samples: [
        expect.objectContaining({ promptCoveragePct: expect.any(Number), ollamaContextLength: 262144 }),
        expect.objectContaining({ promptCoveragePct: expect.any(Number), ollamaContextLength: 262144 })
      ]
    });
    expect(result.authorityStatus).toBe('committed');
    expect(authorityReconciliation.prepareProfilerAuthorityWrite.mock.invocationCallOrder[0])
      .toBeLessThan(ModelContextProbeSnapshot.create.mock.invocationCallOrder[0]);
    expect(ModelContextProbeSnapshot.create.mock.invocationCallOrder[0])
      .toBeLessThan(modelContextProfileService.updateFromProbeSnapshot.mock.invocationCallOrder[0]);
    expect(authorityReconciliation.completeProfilerAuthorityWrite).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe(262144);
    expect(callOrder[1]).toBe(2048);
    expect(callOrder.filter(numCtx => numCtx === 262144)).toHaveLength(2);
  });

  it('does not manufacture a smaller window from a throughput threshold', async () => {
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 32768
      }
    });
    ollamaClient.listRunning.mockImplementation(async (_hostUrl) => ({
      models: [{
        name: 'gemma4:26b',
        model: 'gemma4:26b',
        size: 100,
        size_vram: 100,
        context_length: 32768
      }]
    }));
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      const numCtx = payload.options.num_ctx;
      if (numCtx === 2048) {
        return { eval_count: 60, eval_duration: 1e9, prompt_eval_count: 1600 };
      }

      return {
        eval_count: 64,
        eval_duration: numCtx < 32768 ? 2e9 : 4e9,
        prompt_eval_count: Math.floor(numCtx * 0.8)
      };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1'
    });

    expect(result.testedNumCtx).toBe(32768);
    expect(result.steps.map((step) => step.numCtx)).toEqual(expect.arrayContaining([
      16384,
      32768
    ]));
  });

  it('rejects a candidate that returns too few completion tokens', async () => {
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 4096
      }
    });
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      const numCtx = payload.options.num_ctx;
      if (numCtx === 2048) {
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
      }
      return { eval_count: 2, eval_duration: 1e9, prompt_eval_count: 3200 };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 4096
    });

    expect(result.testedNumCtx).toBe(2048);
    const failedStep = result.steps.find((step) => step.numCtx === 4096);
    expect(failedStep).toMatchObject({
      completionTokens: 2,
      passed: false,
      requestedCompletionTokens: 64
    });
    expect(failedStep.reason).toMatch(/Short completion/);
  });

  it('keeps a timed-out candidate as the measured context boundary', async () => {
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 4096
      }
    });
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      if (payload.options.num_ctx === 2048) {
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
      }
      throw new Error('Ollama POST /api/generate timed out after 120000ms');
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 4096
    });

    expect(result).toEqual(expect.objectContaining({
      status: 'completed',
      testedNumCtx: 2048
    }));
    expect(result.steps.find((step) => step.numCtx === 4096)).toMatchObject({
      requestSucceeded: false,
      tokensPerSec: 0,
      passed: false,
      reason: 'Ollama POST /api/generate timed out after 120000ms'
    });
    expect(modelContextProfileService.updateFromProbeSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ testedNumCtx: 2048, status: 'completed' }),
      expect.objectContaining({ assertAuthorityActive: expect.any(Function) })
    );
  });

  describe('transport failures', () => {
    // What ollamaClient raises when its deadline expires before Ollama answers.
    const transportError = () => Object.assign(new Error('Ollama POST /api/generate timed out after 420000ms'), {
      transportFailure: true,
      code: 'ETIMEDOUT'
    });
    const probeTo4096 = () => contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 4096
    });

    beforeEach(() => {
      ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 4096 } });
      ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
        if (payload.options.num_ctx === 2048) {
          return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
        }
        throw transportError();
      });
    });

    it('records a transport failure on a fully GPU-resident model as inconclusive, not as a capacity limit', async () => {
      const result = await probeTo4096();

      expect(result).toEqual(expect.objectContaining({
        status: 'completed',
        testedNumCtx: 2048,
        ceilingFailureKind: 'transport'
      }));
      const failed = result.steps.find((step) => step.numCtx === 4096);
      expect(failed).toMatchObject({
        requestSucceeded: false,
        passed: false,
        failureKind: 'transport',
        failureCode: 'ETIMEDOUT',
        gpuPercent: 100,
        // No throughput was measured, so there is no degradation reading.
        degradationPct: null,
        reason: 'Ollama POST /api/generate timed out after 420000ms'
      });
      expect(failed.samples).toEqual([expect.objectContaining({
        requestSucceeded: false,
        failureKind: 'transport',
        failureCode: 'ETIMEDOUT'
      })]);
      expect(result.steps.find((step) => step.numCtx === 2048)).toMatchObject({
        passed: true,
        failureKind: null
      });
      expect(modelContextProfileService.updateFromProbeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ testedNumCtx: 2048, ceilingFailureKind: 'transport' }),
        expect.anything()
      );
    });

    it('stops the ladder after a timed-out request proven stopped, keeping the verified context (#187)', async () => {
      ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 16384 } });
      let unloaded = false;
      ollamaClient.listRunning.mockImplementation(async () => ({ models: unloaded ? [] : [{
        name: 'gemma4:26b', model: 'gemma4:26b', size: 100, size_vram: 100, context_length: 262144 }] }));
      ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
        const numCtx = payload.options.num_ctx;
        if (numCtx < 8192) return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: Math.floor(numCtx * 0.8) };
        // The run journal aborted it at its deadline and proved it stopped;
        // the runner was unloaded since, so the in-flight sample is the placement.
        unloaded = true;
        throw Object.assign(transportError(), { stopProof: { outcome: 'runner_unloaded',
          baseline: { size: 100, sizeVram: 100, contextLength: 8192 } } });
      });

      const result = await contextProbeService.probeModelContext('gemma4:26b', {
        hostUrl: 'http://192.0.2.66:11434', artifactIdentity: ARTIFACT, acknowledgeMaintenance: true,
        workloadId: 'context-workload-1', maxCtx: 16384
      });

      expect(result).toEqual(expect.objectContaining({ status: 'completed', testedNumCtx: 4096, ceilingFailureKind: 'transport' }));
      expect(result.steps.find(step => step.numCtx === 8192)).toMatchObject({
        passed: false, failureKind: 'transport', failureCode: 'ETIMEDOUT', requestStopProven: true, gpuPercent: 100
      });
      // One sample at 8192, then no refinement and no larger candidate.
      const sent = ollamaClient.generate.mock.calls.map(([, payload]) => payload.options.num_ctx);
      expect(sent.filter(numCtx => numCtx > 4096)).toEqual([8192]);
      expect(result.steps.filter(step => step.passed).map(step => step.numCtx)).toEqual([2048, 4096]);
    });

    it('measures lower CPU contexts before a large resident context times out', async () => {
      hostConfig.getHostResidency.mockReturnValue('cpu');
      ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 8192 } });
      let currentCtx = 8192;
      ollamaClient.listRunning.mockImplementation(async () => ({ models: [{
        name: ARTIFACT.model, size: 100, size_vram: 0, context_length: currentCtx
      }] }));
      ollamaClient.generate.mockImplementation(async (_host, payload) => {
        currentCtx = payload.options.num_ctx;
        if (currentCtx === 8192) {
          throw Object.assign(transportError(), { stopProof: { outcome: 'expiry_refreshed',
            baseline: { size: 100, sizeVram: 0, contextLength: currentCtx } } });
        }
        return { eval_count: 64, eval_duration: 8e9, prompt_eval_count: Math.floor(currentCtx * 0.8) };
      });

      const result = await contextProbeService.probeModelContext(ARTIFACT.model, {
        hostUrl: ARTIFACT.hostUrl, artifactIdentity: ARTIFACT, acknowledgeMaintenance: true,
        workloadId: 'context-workload-1', maxCtx: 8192
      });

      expect(ollamaClient.generate.mock.calls.map(([, payload]) => payload.options.num_ctx))
        .toEqual([2048, 2048, 4096, 4096, 8192]);
      expect(result).toMatchObject({ status: 'completed', testedNumCtx: 4096, ceilingFailureKind: 'transport' });
      expect(result.steps.find(step => step.numCtx === 8192))
        .toMatchObject({ requestStopProven: true, passed: false, gpuPercent: 0, residency: 'cpu' });
    });

    it('sends no baseline after a resident GPU pretest timed out and was proven stopped', async () => {
      ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 4096 } });
      ollamaClient.listRunning.mockResolvedValue({ models: [{
        name: ARTIFACT.model, size: 100, size_vram: 100, context_length: 4096
      }] });
      ollamaClient.generate.mockImplementation(async (_host, payload) => {
        if (payload.options.num_ctx === 4096) {
          throw Object.assign(transportError(), { stopProof: { outcome: 'expiry_refreshed',
            baseline: { size: 100, sizeVram: 100, contextLength: 4096 } } });
        }
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
      });

      await expect(contextProbeService.probeModelContext(ARTIFACT.model, {
        hostUrl: ARTIFACT.hostUrl, artifactIdentity: ARTIFACT, acknowledgeMaintenance: true,
        workloadId: 'context-workload-1', maxCtx: 4096
      })).rejects.toThrow('before a baseline was verified');

      expect(ollamaClient.generate.mock.calls.map(([, payload]) => payload.options.num_ctx)).toEqual([4096]);
      expect(modelContextProfileService.updateFromProbeSnapshot).not.toHaveBeenCalled();
      expect(ModelContextProbeSnapshot.create).toHaveBeenCalledWith([
        expect.objectContaining({ status: 'failed', testedNumCtx: null,
          steps: [expect.objectContaining({ numCtx: 4096, requestStopProven: true })] })
      ], undefined);
    });

    it('reports the committed ceiling when the context profile retained a higher one', async () => {
      modelContextProfileService.updateFromProbeSnapshot.mockResolvedValue({ maxVerifiedContext: 4096 });

      await expect(probeTo4096()).resolves.toEqual(expect.objectContaining({
        testedNumCtx: 2048,
        maxVerifiedContext: 4096
      }));
    });

    it('keeps a transport failure as capacity evidence when the model spilled off GPU', async () => {
      ollamaClient.listRunning.mockResolvedValue({
        models: [{ name: 'gemma4:26b', model: 'gemma4:26b', size: 100, size_vram: 60, context_length: 262144 }]
      });
      // The baseline also spills here, so assess the failed rung directly.
      const step = await contextProbeService._internal.runStep(
        'http://192.0.2.66:11434', 'gemma4:26b', 4096, 1000
      );

      expect(contextProbeService._internal.assessProbeStep(step, 64)).toMatchObject({
        passed: false,
        failureKind: 'capacity',
        gpuPercent: 60
      });
    });

    it('keeps a transport failure as capacity evidence when the requested context was never loaded', async () => {
      ollamaClient.listRunning.mockResolvedValue({
        models: [{ name: 'gemma4:26b', model: 'gemma4:26b', size: 100, size_vram: 100, context_length: 2048 }]
      });

      const result = await probeTo4096();

      expect(result.ceilingFailureKind).toBe('capacity');
      expect(result.steps.find((step) => step.numCtx === 4096)).toMatchObject({
        passed: false,
        failureKind: 'capacity'
      });
    });

    it('keeps a transport failure as capacity evidence when GPU residency is unknown', async () => {
      ollamaClient.listRunning.mockImplementation(async () => ({ models: [] }));
      const step = await contextProbeService._internal.runStep(
        'http://192.0.2.66:11434', 'gemma4:26b', 4096, 1000
      );

      expect(contextProbeService._internal.assessProbeStep(step, 64)).toMatchObject({
        passed: false,
        failureKind: 'capacity',
        gpuPercent: null
      });
    });

    it('treats an error answered by the runtime as capacity evidence', async () => {
      ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
        if (payload.options.num_ctx === 2048) {
          return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
        }
        throw Object.assign(new Error('Ollama POST /api/generate returned 500: model requires more system memory'), {
          status: 500
        });
      });

      const result = await probeTo4096();

      expect(result.ceilingFailureKind).toBe('capacity');
      expect(result.steps.find((step) => step.numCtx === 4096)).toMatchObject({
        failureKind: 'capacity',
        failureCode: null
      });
    });

    it('reports no ceiling failure when every candidate up to the upper bound passed', async () => {
      ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => ({
        eval_count: 64,
        eval_duration: 1e9,
        prompt_eval_count: Math.floor(payload.options.num_ctx * 0.8)
      }));

      const result = await probeTo4096();

      expect(result).toEqual(expect.objectContaining({ testedNumCtx: 4096, ceilingFailureKind: null }));
    });
  });

  it('persists the last good rung when a higher candidate reports zero throughput', async () => {
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 4096
      }
    });
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      if (payload.options.num_ctx === 2048) {
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
      }
      return { eval_count: 0, eval_duration: 0, prompt_eval_count: 0 };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 4096
    });

    expect(result).toEqual(expect.objectContaining({
      status: 'completed',
      testedNumCtx: 2048
    }));
    expect(result.steps.find((step) => step.numCtx === 4096)).toMatchObject({
      requestSucceeded: true,
      tokensPerSec: 0,
      passed: false,
      reason: 'Context ceiling: 0 tok/s'
    });
    expect(modelContextProfileService.updateFromProbeSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ testedNumCtx: 2048, status: 'completed' }),
      expect.objectContaining({ assertAuthorityActive: expect.any(Function) })
    );
  });

  it('does not reject a positive measurement using an arbitrary throughput ceiling', async () => {
    ollamaClient.showModel.mockResolvedValue({
      model_info: {
        'general.context_length': 4096
      }
    });
    ollamaClient.generate.mockImplementation(async (_hostUrl, payload) => {
      const numCtx = payload.options.num_ctx;
      if (numCtx === 2048) {
        return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
      }
      return { eval_count: 64, eval_duration: 64000, prompt_eval_count: 3200 };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 4096
    });

    expect(result).toEqual(expect.objectContaining({
      status: 'completed',
      testedNumCtx: 4096,
      atLimitTokensPerSec: 1000000
    }));
    expect(ollamaClient.generate.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const [, payload] of ollamaClient.generate.mock.calls) {
      expect(payload.options).toMatchObject({ temperature: 0, seed: 7 });
    }
  });

  it.each([false, true])('stops repeating a failed Full candidate (resident seed: %s)', async (residentSeed) => {
    let currentCtx = residentSeed ? 4096 : 2048;
    ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 4096 } });
    ollamaClient.listRunning.mockImplementation(async () => ({
      models: [{ name: 'gemma4:26b', size: 100, size_vram: 100, context_length: currentCtx }]
    }));
    ollamaClient.generate.mockImplementation(async (_host, payload) => {
      currentCtx = payload.options.num_ctx;
      if (currentCtx === 4096) throw new Error('probe timed out');
      return { eval_count: 64, eval_duration: 1e9, prompt_eval_count: 1600 };
    });
    const progress = jest.fn();
    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: ARTIFACT.hostUrl, artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true, workloadId: 'context-workload-1',
      maxCtx: 4096, candidateRepeats: 5, onProgress: progress
    });

    expect(ollamaClient.generate.mock.calls.filter(([, payload]) => payload.options.num_ctx === 4096)).toHaveLength(1);
    expect(result.testedNumCtx).toBe(2048);
    expect(result.steps.find(step => step.numCtx === 2048).repetitionCount).toBe(5);
    expect(result.steps.find(step => step.numCtx === 4096)).toMatchObject({
      passed: false, reason: 'probe timed out', repetitionCount: 1,
      throughputStatistics: { attemptedSampleCount: 1, sampleCount: 0, minimumSamples: 5, reliability: 'unknown' }
    });
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sample', numCtx: 2048, sample: 5, sampleCount: 5
    }));
  });

  it('retains five deterministic samples with Student-t confidence for Full candidates', async () => {
    ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 2048 } });
    ollamaClient.listRunning.mockResolvedValue({
      models: [{ name: 'gemma4:26b', size: 100, size_vram: 100, context_length: 2048 }]
    });
    const speeds = [40, 41, 39, 40, 40];
    ollamaClient.generate.mockImplementation(async () => {
      const speed = speeds.shift();
      return { eval_count: 40, eval_duration: (40 / speed) * 1e9, prompt_eval_count: 1600 };
    });

    const result = await contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 2048,
      candidateRepeats: 5
    });

    expect(ollamaClient.generate).toHaveBeenCalledTimes(5);
    expect(result.steps[0]).toEqual(expect.objectContaining({
      repetitionCount: 5,
      samples: expect.arrayContaining([expect.objectContaining({ passed: true })]),
      throughputStatistics: expect.objectContaining({
        attemptedSampleCount: 5,
        sampleCount: 5,
        minimumSamples: 5,
        p50: expect.any(Number),
        p95: expect.any(Number),
        coefficientOfVariation: expect.any(Number),
        confidenceInterval95: expect.objectContaining({ method: 'student_t' }),
        reliability: 'high'
      })
    }));
    expect(result).toEqual(expect.objectContaining({
      performanceKneeContext: 2048,
      performanceKneeDegradationThreshold: 15,
      qualityVerifiedContext: null,
      qualityContextStatus: 'unknown'
    }));
  });

  it('keeps the raw snapshot diagnostic but fails the run when context authority persistence fails', async () => {
    ollamaClient.showModel.mockResolvedValue({ model_info: { 'general.context_length': 2048 } });
    ollamaClient.listRunning.mockResolvedValue({
      models: [{ name: 'gemma4:26b', size: 100, size_vram: 100, context_length: 2048 }]
    });
    ollamaClient.generate.mockResolvedValue({
      eval_count: 64,
      eval_duration: 1e9,
      prompt_eval_count: 1600
    });
    modelContextProfileService.updateFromProbeSnapshot.mockRejectedValueOnce(new Error('mongo unavailable'));

    await expect(contextProbeService.probeModelContext('gemma4:26b', {
      hostUrl: 'http://192.0.2.66:11434',
      artifactIdentity: ARTIFACT,
      acknowledgeMaintenance: true,
      workloadId: 'context-workload-1',
      maxCtx: 2048
    })).rejects.toThrow('mongo unavailable');
    expect(ModelContextProbeSnapshot.create).toHaveBeenCalledWith(
      [expect.objectContaining({ status: 'completed' })],
      undefined
    );
    expect(modelContextProfileService.invalidateIfSnapshot).not.toHaveBeenCalled();
    expect(authorityReconciliation.completeProfilerAuthorityWrite).not.toHaveBeenCalled();
  });

  it('tombstones an ambiguously committed snapshot when authority is lost after the write', async () => {
    const controller = new AbortController();
    let checkpointCount = 0;
    const lost = Object.assign(new Error('claim heartbeat rejected'), { code: 'BENCHMARK_CLAIM_LOST' });
    const checkpoint = jest.fn(() => {
      checkpointCount += 1;
      if (checkpointCount === 2) throw lost;
    });

    await expect(contextProbeService._internal.persistProbeSnapshot({
      modelName: 'gemma4:26b',
      hostUrl: ARTIFACT.hostUrl,
      status: 'completed'
    }, { signal: controller.signal, checkpoint })).rejects.toBe(lost);

    expect(ModelContextProbeSnapshot.create).toHaveBeenCalledWith(
      [expect.objectContaining({ _id: expect.anything(), status: 'completed' })],
      { signal: controller.signal }
    );
    expect(ModelContextProbeSnapshot.updateOne).toHaveBeenCalledWith(
      { _id: expect.anything() },
      expect.objectContaining({
        $set: expect.objectContaining({ authorityStatus: 'rejected' })
      }),
      { upsert: true }
    );
  });
});

describe('validateThroughput', () => {
  const assess = contextProbeService._internal.validateThroughput;

  it('accepts any positive finite measurement', () => {
    const r = assess(1_000_000, { modelName: 'gemma4:26b', hostUrl: 'http://192.0.2.66:11434' });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });

  it('treats zero as a measured context boundary but rejects corrupt values', () => {
    expect(assess(0)).toEqual({ plausible: true, detail: null });
    expect(assess(-1).plausible).toBe(false);
    expect(assess(Number.NaN).plausible).toBe(false);
    expect(assess(Number.POSITIVE_INFINITY).plausible).toBe(false);
  });

  it('does not reject measured throughput using guessed hardware or quantization', () => {
    const r = assess(5000, { modelName: 'ax/qwen3-coder:30b-instruct-q4_K_M', hostUrl: 'http://192.0.2.99:11434' });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });

  it('does NOT false-flag a *-qat MoE model (ambiguous quant → ceiling skipped)', () => {
    // gemma4:26b-a4b-it-qat has no parseable quant → B1 skipped, flat backstop only.
    const r = assess(5000, { modelName: 'ax/gemma4:26b-a4b-it-qat', hostUrl: 'http://192.0.2.99:11434' });
    expect(r.plausible).toBe(true);
  });

  it('does NOT apply the ceiling on an unknown host (no bandwidth → flat only)', () => {
    const r = assess(5000, { modelName: 'ax/qwen3-coder:30b-instruct-q4_K_M', hostUrl: 'http://192.0.2.66:11434' });
    expect(r.plausible).toBe(true);
  });

  it('accepts a realistic reading for an explicit-quant model on a known host', () => {
    // qwen3.6:27b q8 on .99: ceiling ≈ 35 tok/s, ×2 ≈ 70. 30 tok/s is fine.
    const r = assess(30, { modelName: 'ax/qwen3.6:27b-mtp-q8_0', hostUrl: 'http://192.0.2.99:11434' });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });

  it('does not quarantine a reading within one reported tenth of the ceiling', () => {
    const r = assess(69.4, { modelName: 'ax/qwen3.6:27b-mtp-q8_0', hostUrl: 'http://192.0.2.199:11434' });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });

  it('accepts an ordinary measured reading without a synthetic boundary', () => {
    const r = assess(69.5, { modelName: 'ax/qwen3.6:27b-mtp-q8_0', hostUrl: 'http://192.0.2.199:11434' });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });

  it('accepts Ornith/qwen35moe throughput even when the tag omits -a3b', () => {
    const r = assess(130.5, {
      modelName: 'ornith:35b-q4_K_M',
      hostUrl: 'http://192.0.2.199:11434',
      architecture: 'qwen35moe',
      modelInfo: {
        'general.architecture': 'qwen35moe',
        'general.parameter_count': 34660610688
      }
    });
    expect(r.plausible).toBe(true);
    expect(r.detail).toBeNull();
  });
});

describe('assessProbeStep', () => {
  const assess = contextProbeService._internal.assessProbeStep;

  it('rejects a small CPU spill even when the displayed GPU percentage rounds to 100', async () => {
    ollamaClient.listRunning.mockResolvedValue({ models: [{ name: 'gemma4:26b', size: 100000, size_vram: 99999, context_length: 8192 }] });
    const offload = await contextProbeService._internal.snapshotGpuOffload('http://host:11434', 'gemma4:26b');
    expect(assess({ passed: true, numCtx: 8192, tokensPerSec: 40,
      gpuPercent: offload.gpuPercent, gpuSizeTotal: offload.sizeTotal, gpuSizeVram: offload.sizeVram,
      ollamaContextLength: offload.contextLength, promptCoveragePct: 80 }, 50).passed).toBe(false);
  });

  it('records co-residents from the same inventory read, and unknown when it fails', async () => {
    ollamaClient.listRunning.mockResolvedValueOnce({ models: [
      { name: 'gemma4:26b', size: 100000, size_vram: 100000, context_length: 65536 },
      { name: 'bge-m3:latest', size: 2000, size_vram: 1500, context_length: 8192 }
    ] });
    const offload = await contextProbeService._internal.snapshotGpuOffload('http://host:11434', 'gemma4:26b');
    expect(offload.gpuPercent).toBe(100);
    expect(offload.coResidents).toEqual([{ model: 'bge-m3:latest', size: 2000, sizeVram: 1500, contextLength: 8192 }]);
    ollamaClient.listRunning.mockRejectedValueOnce(new Error('offline'));
    const unknown = await contextProbeService._internal.snapshotGpuOffload('http://host:11434', 'gemma4:26b');
    expect(unknown.coResidents).toBeNull();
  });

  it('uses the same non-thinking mode as throughput measurements', async () => {
    ollamaClient.generate.mockResolvedValue({ eval_count: 64, eval_duration: 1e9 });
    await contextProbeService._internal.sendProbeRequest('http://host:11434', 'gemma4:26b', 'prompt', 8192, 5000);
    expect(ollamaClient.generate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ think: false }), expect.anything());
  });

  it('rejects an Ollama context clamp and a short prompt evaluation', () => {
    const clamped = assess({
      passed: true,
      numCtx: 8192,
      tokensPerSec: 40,
      gpuPercent: 100,
      gpuSizeTotal: 100,
      gpuSizeVram: 100,
      ollamaContextLength: 4096,
      promptCoveragePct: 80,
      minimumPromptCoveragePct: 70
    }, 50);
    expect(clamped).toMatchObject({ passed: false });
    expect(clamped.reason).toContain('below requested 8192');

    const shortPrompt = assess({
      passed: true,
      numCtx: 8192,
      tokensPerSec: 40,
      gpuPercent: 100,
      gpuSizeTotal: 100,
      gpuSizeVram: 100,
      ollamaContextLength: 8192,
      promptCoveragePct: 40,
      minimumPromptCoveragePct: 70
    }, 50);
    expect(shortPrompt).toMatchObject({ passed: false });
    expect(shortPrompt.reason).toContain('below required 70%');
  });

  it('treats missing GPU residency evidence as unknown, never no-spill', () => {
    const result = assess({
      passed: true,
      numCtx: 8192,
      tokensPerSec: 40,
      gpuPercent: null,
      ollamaContextLength: 8192,
      promptCoveragePct: 80,
      minimumPromptCoveragePct: 70
    }, 50);
    expect(result).toMatchObject({ passed: false });
    expect(result.reason).toContain('GPU residency unknown');
  });
});

describe('findInvalidThroughputStep', () => {
  const findInvalid = contextProbeService._internal.findInvalidThroughputStep;

  it('ignores the zero placeholder from a failed request', () => {
    expect(findInvalid([
      { numCtx: 65536, requestSucceeded: false, tokensPerSec: 0 }
    ])).toBeUndefined();
  });

  it('accepts zero from a successful request as a boundary', () => {
    expect(findInvalid([
      { numCtx: 65536, requestSucceeded: true, tokensPerSec: 0 }
    ])).toBeUndefined();
  });

  it('still rejects a corrupt measurement', () => {
    const step = { numCtx: 65536, requestSucceeded: true, tokensPerSec: -1 };
    expect(findInvalid([step])).toBe(step);
  });
});
