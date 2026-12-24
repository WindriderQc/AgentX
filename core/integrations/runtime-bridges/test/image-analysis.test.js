'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { PNG } = require('pngjs');
const { visionMessages, analyzeImages, visionAvailable, isVisionReceipt } = require('../../../src/services/imageAnalysisService');
const { ollamaMessages } = require('../llm-gateway/messages');

const image = 'data:image/png;base64,' + PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) }).toString('base64');
const messages = [{ role: 'user', content: [
  { type: 'text', text: 'Describe the colored shapes.' }, { type: 'image_url', image_url: { url: image } }
] }];
const task = { hostUrl: 'http://local.test:11434', model: 'pinned', contextSize: 8192, pinAligned: true };
function runtime(execute, route = task) {
  return { routing: { getEffectiveSnapshot: async () => ({ tasks: { daily_operator: route } }) }, inference: { execute } };
}
function completed({ consumerContract, attribution }) {
  return { ok: true, status: 200, metadata: { hostUrl: task.hostUrl, model: task.model, consumerContract, upstreamProtocol: 'ollama' },
    localReceipt: { requestId: attribution.correlationId, runId: attribution.workItemId, released: true },
    body: { model: task.model, done: true, done_reason: 'stop', message: { role: 'assistant', content: 'White square.' } } };
}

test('image analysis uses an exact local pin and preserves request identity and the original pixels', async () => {
  const requestId = randomUUID();
  const { text, nativeReceipt } = await analyzeImages({ messages, requestId, runtimeServices: runtime(async (input, options) => {
    assert.equal(input.execution, undefined);
    assert.equal(input.stream, false);
    assert.equal(input.tools, undefined);
    assert.equal(options.sourcePolicy, 'local-only');
    assert.equal(options.hostUrl, task.hostUrl);
    assert.equal(input.options.num_ctx, task.contextSize);
    assert.equal(input.model, task.model);
    assert.deepEqual(input.messages[1].images, [image.split(',')[1]]);
    return completed(options);
  }) });
  assert.equal(isVisionReceipt(nativeReceipt, requestId), true);
  assert.equal(isVisionReceipt(nativeReceipt, randomUUID()), false);
  assert.equal(isVisionReceipt({ ...nativeReceipt, runId: requestId }, requestId), false);
  assert.equal(text, 'White square.');
});

test('availability needs both a pin and confirmed vision on that host, without inference', async () => {
  let checks = 0, calls = 0;
  const fetch = capabilities => async (url, input) => {
    checks++;
    assert.equal(url, task.hostUrl + '/api/show');
    assert.deepEqual(JSON.parse(input.body), { model: task.model });
    return { ok: true, text: async () => JSON.stringify({ capabilities }) };
  };
  const execute = () => { calls++; };
  const runtimeServices = runtime(execute);
  assert.equal(await visionAvailable({ runtimeServices, fetch: fetch(['vision']) }), true);
  assert.equal(await visionAvailable({ runtimeServices, fetch: fetch(['completion']) }), false);
  const unpinned = runtime(execute, { ...task, pinAligned: false });
  assert.equal(await visionAvailable({ runtimeServices: unpinned, fetch: fetch(['vision']) }), false);
  await assert.rejects(analyzeImages({ messages, runtimeServices: unpinned }), e => e.executionState === 'not-dispatched');
  assert.equal(calls, 0);
  assert.equal(checks, 2);
});

test('empty, remote, corrupt and oversized inputs refuse before dispatch', async () => {
  let calls = 0;
  for (const input of [
    [{ role: 'user', content: 'No image.' }],
    ...['http://private.test/image.png', 'data:image/png;base64,iVBORw0KGgo=', image.replace('png', 'jpeg')].map(url =>
      [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }])
  ]) await assert.rejects(analyzeImages({ messages: input, runtimeServices: runtime(() => { calls++; }) }),
    e => e.statusCode === 400 && e.executionState === 'not-dispatched');
  assert.equal(calls, 0);
  const huge = 'data:image/png;base64,' + Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64');
  assert.throws(() => visionMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: huge } }] }]), e => e.statusCode === 413);
});

test('incomplete, wrong-route and mismatched evidence never becomes a verified analysis or a retry', async () => {
  for (const change of [
    r => { delete r.localReceipt; }, r => { r.localReceipt.requestId = randomUUID(); }, r => { r.localReceipt.runId = randomUUID(); },
    r => { r.localReceipt.released = false; }, r => { r.metadata.hostUrl = 'another'; }, r => { r.body.model = 'another'; },
    r => { r.body.done_reason = 'length'; }, r => { r.body.message.tool_calls = [{}]; },
    r => { r.body.done = false; }, r => { r.body.message.content = ' '; }, r => { r.ok = false; r.status = 503; }
  ]) {
    let calls = 0;
    await assert.rejects(analyzeImages({ messages, runtimeServices: runtime(async (_, options) => {
      calls++; const result = completed(options); change(result); return result;
    }) }), e => e.statusCode >= 500 && e.executionState === 'unknown');
    assert.equal(calls, 1);
  }
});

test('reasoning sends inline image bytes to the model instead of removing them', () => {
  assert.deepEqual(ollamaMessages(messages), [{ role: 'user', content: 'Describe the colored shapes.', images: [image.split(',')[1]] }]);
  assert.deepEqual(ollamaMessages([{ role: 'user', content: 'image', images: ['base64'] }]), [{ role: 'user', content: 'image', images: ['base64'] }]);
  assert.deepEqual(ollamaMessages([{ role: 'tool', tool_call_id: 'c1', content: [{ type: 'input_image', image_url: image }] }])[0].images,
    [image.split(',')[1]]);
});

test('remote, malformed and system images are refused rather than fetched or dropped', () => {
  const refused = error => error.code === 'GATEWAY_IMAGE_INVALID' && error.statusCode === 400;
  assert.throws(() => ollamaMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://private.test/a.png' } }] }]), refused);
  assert.throws(() => ollamaMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zz4=' } }] }]), refused);
  assert.throws(() => ollamaMessages([{ role: 'user', content: 'x', images: [42] }]), refused);
  assert.throws(() => ollamaMessages([{ role: 'system', content: [{ type: 'image_url', image_url: { url: image } }] }]), refused);
});
