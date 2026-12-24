'use strict';

const { request } = require('node:http');
const { createHash } = require('node:crypto');
const { isAbsolute } = require('node:path');

const TRANSPORT = 'hermes-cloudx';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = (code, executionState = 'unknown', executionReceipt) =>
  Object.assign(new Error('CloudX report unavailable'), { code, executionState, executionReceipt });

// A read-only bind mount suffices. No TCP endpoint, provider secret or agent
// execution is accepted from a task or its runner.
async function exchange(path, body, signal) {
  const socketPath = process.env.AGENTX_REPORT_CLOUDX_SOCKET;
  if (!socketPath || !isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 107)
    throw fail('CLOUDX_NOT_CONFIGURED', 'not-dispatched');
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: body ? 'POST' : 'GET',
      agent: false, signal, headers: { 'content-type': 'application/json' } }, res => {
      let bytes = 0;
      const chunks = [];
      res.on('data', chunk => {
        if ((bytes += chunk.length) > 8_000_000) return res.destroy(fail('CLOUDX_RESPONSE_TOO_LARGE'));
        chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks));
          if (res.statusCode !== 200) {
            const refused = result.state === 'not-dispatched' && /^CLOUDX_[A-Z_]{1,64}$/.test(result.code);
            return reject(refused ? fail(result.code, 'not-dispatched') : fail('CLOUDX_REPORT_UNCONFIRMED'));
          }
          resolve(result);
        } catch { reject(fail('CLOUDX_REPORT_UNCONFIRMED')); }
      });
    });
    req.once('error', () => reject(fail('CLOUDX_REPORT_UNCONFIRMED')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function bindPolicy(policy, send = exchange) {
  const blocked = { ...policy, transport: TRANSPORT, enabled: false, requested: policy.enabled,
    availableModels: [], eligibleModels: [], availability: 'unavailable' };
  try {
    const catalog = await send('/status', null, AbortSignal.timeout(2_000));
    if (catalog.schema !== 'agentx.cloudx-report/v1' || !sha(catalog.fingerprint) || catalog.billing !== 'included'
      || !Array.isArray(catalog.models) || catalog.models.length !== 2 || new Set(catalog.models).size !== 2
      || !catalog.models.every(model => typeof model === 'string' && /^openai\/[A-Za-z0-9._-]{1,120}$/.test(model))) return blocked;
    const eligibleModels = policy.models.filter(model => catalog.models.includes(model));
    return { ...blocked, enabled: policy.enabled && !!eligibleModels.length,
      availability: eligibleModels.length ? 'ready' : 'no-approved-model',
      availableModels: catalog.models, eligibleModels, fingerprint: catalog.fingerprint };
  } catch { return blocked; }
}

async function run({ identity, messages, model, maxTokens, fingerprint, signal, timeoutMs },
  { send = exchange, recordUsage = usage => require('./runtimeUsageService').ingestRuntimeUsage(usage) } = {}) {
  const { requestId, callId, prepareId } = identity;
  if (!sha(fingerprint) || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || signal?.aborted)
    throw fail('CLOUDX_INVALID_REPORT', 'not-dispatched');
  const body = { requestId, callId, prepareId, fingerprint, model, messages, maxTokens, maxCalls: 1, maxCostNanodollars: 0 };
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs || 165000, 165000)));
  const result = await send('/v1/report', body, signal ? AbortSignal.any([signal, deadline]) : deadline);
  const receipt = result?.receipt;
  const usage = receipt?.usage;
  if (result?.state !== 'completed' || receipt?.source !== 'hermes/cloudx' || receipt.model !== model
    || receipt.modelCalls !== 1 || receipt.tools !== 0 || receipt.billing !== 'included'
    || !sha(receipt.runHash) || !sha(receipt.responseHash) || receipt.requestHash !== digest(body)
    || !Number.isSafeInteger(usage?.inputTokens) || usage.inputTokens < 1
    || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 1
    || !Number.isSafeInteger(usage.cachedInputTokens) || usage.cachedInputTokens < 0 || usage.cachedInputTokens > usage.inputTokens)
    throw fail('CLOUDX_RECEIPT_MISMATCH');
  const { inputTokens, outputTokens, cachedInputTokens } = usage;
  const logged = await recordUsage({ runtime: 'hermes', instanceId: 'cloudx-reports', runId: receipt.runHash, callIndex: 0,
    transport: 'direct-provider', billing: 'subscription', provider: 'openai-codex', model: model.slice('openai/'.length),
    inputTokens, outputTokens, cachedInputTokens, completedAt: receipt.completedAt });
  if (!sha(logged?.receiptId) || logged.costSource !== 'subscription') throw fail('CLOUDX_USAGE_UNCONFIRMED');
  const proof = { billing: { kind: 'included' }, cost: { nanodollars: 0, source: 'subscription' },
    usage: { input: inputTokens, output: outputTokens, cached: cachedInputTokens },
    native: { transport: TRANSPORT, usageReceiptId: logged.receiptId, requestHash: receipt.requestHash,
      runHash: receipt.runHash, responseHash: receipt.responseHash } };
  if (typeof result.answer !== 'string' || !result.answer.trim() || digest(result.answer) !== receipt.responseHash
    || outputTokens > maxTokens) throw fail('CLOUDX_OUTPUT_UNUSABLE', 'completed', proof);
  return { ok: true, body: { model, message: { role: 'assistant', content: result.answer },
    prompt_eval_count: inputTokens, eval_count: outputTokens, done: true, done_reason: 'stop' }, metadata: { receipt: proof } };
}

module.exports = { TRANSPORT, bindPolicy, run };
