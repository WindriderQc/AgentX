'use strict';

/**
 * First-token samples for a model that decodes in silence.
 *
 * With thinking off, some runtimes withhold what a model still reasons before
 * it answers: tokens are generated, the stream carries none of them, and a
 * throughput sample reaches its decode budget before any text appears. Its
 * time to first token is then unmeasured, not absent. These samples repeat
 * the throughput request with a larger decode budget and time the first
 * streamed text. They never feed tokens per second or the host snapshot.
 */

const hostTestService = require('../hostTestService');
const { measuredNonNegative, _round, _quantile, _sampleFromResult } = require('./profilerStatistics');

const FIRST_TOKEN_NUM_PREDICT = parseInt(process.env.HOST_TEST_FIRST_TOKEN_NUM_PREDICT, 10) || 1024;

const streamedFirstToken = sample => sample.ttftMeasurement === 'streamed_wall_clock' && measuredNonNegative(sample.ttftMs);
const retainedPasses = samples => samples.filter(sample => !sample.discarded && sample.status === 'pass');

/** Every retained pass generated tokens and streamed none of them. */
function decodedInSilence(samples) {
  const passes = retainedPasses(samples || []);
  return passes.length > 0
    && passes.every(sample => !streamedFirstToken(sample) && Number(sample.completionTokens) > 0);
}

function summarizeFirstTokenSamples(samples) {
  const values = retainedPasses(samples || []).filter(streamedFirstToken).map(sample => Number(sample.ttftMs));
  return {
    ttftP50Ms: values.length ? _round(_quantile(values, 0.5)) : null,
    ttftP95Ms: values.length ? _round(_quantile(values, 0.95)) : null,
    ttftSampleCount: values.length
  };
}

/**
 * @returns {Promise<null|{ samples: object[], numPredict: number, summary: object }>}
 *   null when the throughput samples already streamed their first token, or
 *   never generated one.
 */
async function measureFirstTokenAfterSilence({
  modelName, hostUrl, throughputSamples, testOptions, sampleCount, checkpoint = () => {}, notify = () => {}
}) {
  if (!decodedInSilence(throughputSamples)) return null;
  const numPredict = Math.max(FIRST_TOKEN_NUM_PREDICT, Number(testOptions?.numPredict) || 0);
  const count = Math.max(1, Math.trunc(Number(sampleCount)) || 1);
  const samples = [];
  for (let i = 1; i <= count; i++) {
    checkpoint();
    notify('throughput', {
      message: `No text streamed within the throughput budget — first-token sample ${i}/${count} with up to ${numPredict} tokens…`,
      sample: i,
      sampleCount: count
    });
    const result = await hostTestService.testModelOnHost(modelName, hostUrl, {
      ...testOptions,
      warmup: false,
      numPredict,
      persistSnapshot: false
    });
    samples.push({ ..._sampleFromResult(result, i), numPredict });
  }
  return { samples, numPredict, summary: summarizeFirstTokenSamples(samples) };
}

module.exports = {
  FIRST_TOKEN_NUM_PREDICT,
  decodedInSilence,
  summarizeFirstTokenSamples,
  measureFirstTokenAfterSilence
};
