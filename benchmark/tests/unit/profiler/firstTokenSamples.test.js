'use strict';

jest.mock('../../../src/services/hostTestService', () => ({ testModelOnHost: jest.fn() }));

const hostTestService = require('../../../src/services/hostTestService');
const {
  FIRST_TOKEN_NUM_PREDICT,
  decodedInSilence,
  summarizeFirstTokenSamples,
  measureFirstTokenAfterSilence
} = require('../../../src/services/profiler/firstTokenSamples');
const { profileQualificationFailures } = require('../../../src/services/profiler/profilerQualification');

const silent = (sample, extra = {}) => ({
  sample, status: 'pass', tokensPerSec: 97, completionTokens: 64, ttftMs: null, ttftMeasurement: null, discarded: false, ...extra
});
const streamed = (sample, ttftMs) => ({
  sample, status: 'pass', tokensPerSec: 97, completionTokens: 64, ttftMs, ttftMeasurement: 'streamed_wall_clock', discarded: false
});

beforeEach(() => jest.clearAllMocks());

describe('silent decode detection', () => {
  it('holds only when every retained pass generated tokens and streamed none', () => {
    expect(decodedInSilence([silent(1, { discarded: true }), silent(2), silent(3)])).toBe(true);
    expect(decodedInSilence([silent(1), streamed(2, 900)])).toBe(false);
    // No generated token: nothing was withheld, the first token is simply absent.
    expect(decodedInSilence([silent(1, { completionTokens: 0 })])).toBe(false);
    expect(decodedInSilence([silent(1, { completionTokens: null })])).toBe(false);
    expect(decodedInSilence([silent(1, { status: 'timeout' })])).toBe(false);
    expect(decodedInSilence([])).toBe(false);
  });
});

describe('first-token samples', () => {
  it('leaves a model that streams within the throughput budget untouched', async () => {
    const result = await measureFirstTokenAfterSilence({
      modelName: 'model-a', hostUrl: 'http://host:11434', throughputSamples: [streamed(1, 900)],
      testOptions: { numPredict: 64 }, sampleCount: 5
    });
    expect(result).toBeNull();
    expect(hostTestService.testModelOnHost).not.toHaveBeenCalled();
  });

  it('repeats the throughput request with a larger decode budget and keeps the host snapshot unpublished', async () => {
    const delays = [3000, 3100, 2900, 3050, 2950];
    hostTestService.testModelOnHost.mockImplementation(async () => ({
      status: 'pass', tokensPerSec: 130, completionTokens: 375,
      timeToFirstTokenMs: delays.shift(), ttftMeasurement: 'streamed_wall_clock', numCtx: 30720
    }));
    const checkpoint = jest.fn();
    const result = await measureFirstTokenAfterSilence({
      modelName: 'model-a', hostUrl: 'http://host:11434',
      throughputSamples: [silent(1, { discarded: true }), silent(2), silent(3)],
      testOptions: { numPredict: 64, numCtx: 30720, timeoutMs: 60000, benchmarkClaim: { claimBatchId: 'claim-1' } },
      sampleCount: 5, checkpoint
    });

    expect(hostTestService.testModelOnHost).toHaveBeenCalledTimes(5);
    expect(hostTestService.testModelOnHost).toHaveBeenCalledWith('model-a', 'http://host:11434', {
      numPredict: FIRST_TOKEN_NUM_PREDICT, numCtx: 30720, timeoutMs: 60000,
      benchmarkClaim: { claimBatchId: 'claim-1' }, warmup: false, persistSnapshot: false
    });
    expect(checkpoint).toHaveBeenCalledTimes(5);
    expect(result.numPredict).toBe(FIRST_TOKEN_NUM_PREDICT);
    expect(result.samples).toHaveLength(5);
    expect(result.samples[0]).toMatchObject({ sample: 1, ttftMs: 3000, numPredict: FIRST_TOKEN_NUM_PREDICT, completionTokens: 375 });
    expect(result.summary).toEqual({ ttftP50Ms: 3000, ttftP95Ms: 3090, ttftSampleCount: 5 });
  });

  it('reports no first token when the larger budget is still silent, so the profile stays unqualified', async () => {
    hostTestService.testModelOnHost.mockResolvedValue({
      status: 'pass', tokensPerSec: 130, completionTokens: FIRST_TOKEN_NUM_PREDICT, timeToFirstTokenMs: null
    });
    const result = await measureFirstTokenAfterSilence({
      modelName: 'model-a', hostUrl: 'http://host:11434', throughputSamples: [silent(1)], testOptions: {}, sampleCount: 5
    });
    expect(result.summary).toEqual({ ttftP50Ms: null, ttftP95Ms: null, ttftSampleCount: 0 });

    const failures = profileQualificationFailures({
      profileDepth: 'standard', maxVerifiedContext: 8192, recommendedInteractiveContext: 8192, recommendedDocumentContext: 8192,
      requiredRetainedSamples: 5, requiredTtftSamples: 5,
      measurementQuality: { passingSampleCount: 5, reliability: 'high', ...result.summary },
      ttftMs: result.summary.ttftP50Ms, ttftMeasurement: null,
      spill: { verified: true, spillDetected: false }
    });
    expect(failures).toEqual(['streamed_ttft_missing', 'streamed_ttft_sample_minimum_not_met']);
  });

  it('counts only passing samples that streamed their first token', () => {
    expect(summarizeFirstTokenSamples([
      streamed(1, 1000), streamed(2, 2000), silent(3), { ...streamed(4, 9000), status: 'timeout' }
    ])).toEqual({ ttftP50Ms: 1500, ttftP95Ms: 1950, ttftSampleCount: 2 });
  });
});
