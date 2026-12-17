'use strict';

const { readFile } = require('node:fs/promises');
const { zstdDecompressSync } = require('node:zlib');
const { fingerprint } = require('../contract');
const { check, openRuntime } = require('./openclaw-subscription-runtime');

const version = '1.0.0';
const discover = async settings => (await openRuntime(settings)).profile;

function admit({ target, envelope, parameters, input }, profile) {
  check(target.adapter.name === 'openclaw-subscription' && target.adapter.version === version
    && target.api.name === 'openclaw-model-sdk' && target.mode === 'isolated_model'
    && target.billing === 'included' && target.tier === 'free_cloud' && target.pricing.kind === 'free'
    && target.capabilities.judge === false && target.available === true
    && target.catalogFingerprint === profile.fingerprint && target.harness.version === profile.runtimeVersion
    && target.contextWindow === profile.model.contextWindow && target.model === profile.model.id
    && target.provider + '/' + target.model === profile.ref, 'SUBSCRIPTION_TARGET_DRIFT');
  check(envelope.tools.allowed.length === 0 && envelope.budgets.maxTurns === 1 && envelope.budgets.maxToolCalls === 0
    && envelope.budgets.maxCostNanodollars === 0 && envelope.prompt.reference === 'benchmark.candidate.prompt'
    && typeof input.prompt === 'string' && input.prompt.trim(), 'SUBSCRIPTION_POLICY_INVALID');
  check(parameters.thinking === true && parameters.responseFormat === 'text'
    && ['temperature', 'topP', 'seed', 'reasoningMaxTokens'].every(k => parameters[k] == null)
    && Number.isSafeInteger(parameters.maxTokens) && parameters.maxTokens > 0 && parameters.maxTokens <= profile.model.maxTokens
    && Number.isSafeInteger(parameters.timeoutMs) && parameters.timeoutMs > 0 && parameters.timeoutMs <= envelope.budgets.maxDurationMs,
  'SUBSCRIPTION_PARAMETERS_INVALID');
}

// The SDK supplies its own generic instruction if there is no system prompt.
// Rebuild the exact one-message request at its supported payload hook.
function singlePrompt(body, model, text) {
  const [message] = body.input || [];
  check(body.model === model.id && body.store === false && body.stream === true && body.reasoning?.effort === 'low'
    && body.input.length === 1 && message?.role === 'user' && message.content?.length === 1
    && message.content[0].type === 'input_text' && message.content[0].text === text
    && !body.tools && !body.previous_response_id && !body.conversation, 'SUBSCRIPTION_PAYLOAD_DRIFT');
  return { model: model.id, store: false, stream: true, instructions: '',
    input: [{ role: 'user', content: [{ type: 'input_text', text }] }], reasoning: { effort: 'low' } };
}

// Runs only in the broker's per-cell child. Refuse redirects, retries, a
// different endpoint or a changed wire body before handing off to fetch.
async function runSingle(runtime, prompt, timeoutMs, send) {
  const { model } = runtime;
  const context = { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }] };
  const signal = AbortSignal.timeout(timeoutMs);
  const previous = globalThis.fetch;
  let payload, result, calls = 0;
  globalThis.fetch = async (url, init) => {
    check(++calls === 1 && String(url) === model.baseUrl.replace(/\/$/, '') + '/responses'
      && init?.method === 'POST' && payload, 'SUBSCRIPTION_CALL_UNEXPECTED');
    const body = new Headers(init.headers).get('content-encoding') === 'zstd'
      ? zstdDecompressSync(init.body).toString('utf8') : Buffer.from(init.body).toString('utf8');
    check(fingerprint(JSON.parse(body)) === fingerprint(payload), 'SUBSCRIPTION_PAYLOAD_DRIFT');
    return (send || previous)(url, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal, redirect: 'error' });
  };
  try {
    const events = await runtime.stream(context, {
      signal, transport: 'sse', reasoningEffort: 'low', cacheRetention: 'none', maxRetries: 0,
      onPayload: body => {
        check(!payload, 'SUBSCRIPTION_MULTIPLE_PAYLOADS');
        payload = singlePrompt(body, model, prompt);
        return structuredClone(payload);
      }
    });
    for await (const event of events) {
      if (event.type === 'error') throw new Error('OPENCLAW_SUBSCRIPTION_STREAM_FAILED');
      if (event.type === 'done') {
        check(!result, 'SUBSCRIPTION_DUPLICATE');
        result = event.message;
      }
    }
    signal.throwIfAborted();
    check(result && payload && calls === 1 && result.provider === model.provider && result.model === model.id
      && result.stopReason === 'stop', 'SUBSCRIPTION_RESULT_INVALID');
    return { result, payloadFingerprint: fingerprint(payload), contextFingerprint: fingerprint({ role: 'user', text: prompt }) };
  } finally { globalThis.fetch = previous; }
}

async function execute(input, profile, open = openRuntime, send) {
  admit(input, profile);
  const { envelope, target, parameters } = input;
  const started = Date.now();
  const runtime = await open(profile);
  check(fingerprint(runtime.profile) === fingerprint(profile), 'SUBSCRIPTION_ACCOUNT_DRIFT');
  const { result, payloadFingerprint, contextFingerprint } = await runSingle(runtime, input.input.prompt, parameters.timeoutMs, send);
  const usage = result.usage;
  check(['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every(k => Number.isSafeInteger(usage?.[k]) && usage[k] >= 0)
    && usage.input + usage.cacheRead + usage.cacheWrite > 0 && usage.output > 0
    && usage.totalTokens === usage.input + usage.cacheRead + usage.cacheWrite + usage.output, 'SUBSCRIPTION_USAGE_UNVERIFIED');
  // This native API does not have a configurable generation limit. The requested
  // answer budget is a condition of acceptance, including billed reasoning.
  check(usage.output <= parameters.maxTokens && usage.totalTokens <= envelope.budgets.maxTokens, 'SUBSCRIPTION_USAGE_EXCEEDED');
  check(result.content.every(b => b.type === 'text' || b.type === 'thinking'), 'SUBSCRIPTION_UNEXPECTED_TOOL');
  const output = result.content.filter(b => b.type === 'text').map(b => b.text).join('');
  check(output.trim(), 'SUBSCRIPTION_VISIBLE_FINAL_MISSING');
  const responseFingerprint = fingerprint(output);
  return { requestFingerprint: fingerprint({ targetFingerprint: target.fingerprint, envelopeFingerprint: envelope.fingerprint,
    promptFingerprint: envelope.prompt.fingerprint }), output, responseFingerprint, finishReason: 'stop', fallbackUsed: false,
    actual: { provider: target.provider, providerVersion: 'openclaw-native-sdk', model: result.model, modelVersion: 'unknown',
      harnessVersion: profile.runtimeVersion, adapterVersion: version, environmentId: target.profile.id, environmentVersion: target.profile.version,
      environmentFingerprint: process.env.AGENTX_OBSERVED_PROFILE_FINGERPRINT, runtimeFingerprint: process.env.AGENTX_OBSERVED_RUNTIME_FINGERPRINT, modelDigest: null },
    execution: { source: 'openclaw', mode: 'model', modelCalls: 1, toolsExecuted: 0,
      nativeReceiptFingerprint: fingerprint({ contextFingerprint, payloadFingerprint, responseFingerprint, usage, profile: profile.fingerprint }),
      targetFingerprint: profile.fingerprint, contextFingerprint, payloadFingerprint, reasoningEffort: 'low',
      outputLimitMode: 'verified-usage', providerMaxOutputTokens: profile.model.maxTokens,
      noMemory: true, noAgentPrompt: true, noTools: true, noRuntimeFallback: true, providerRoutingPinned: true,
      modelVersionSource: 'not-observed', upstreamProvider: null, costSource: 'runtime-estimate' },
    usage: { durationMs: Date.now() - started, inputTokens: usage.totalTokens - usage.output, outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, turns: 1, toolCalls: 0 } };
}

async function main() {
  check(process.argv[2] === '--profile' && process.argv[3], 'PROFILE_REQUIRED');
  const profile = JSON.parse(await readFile(process.argv[3], 'utf8'));
  const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
  const result = await execute(JSON.parse(Buffer.concat(chunks).toString('utf8')), profile);
  process.stdout.write(JSON.stringify(result));
}
if (require.main === module) main().catch(error => {
  process.stderr.write(/^OPENCLAW_[A-Z_]+$/.test(error.message) ? error.message : 'OPENCLAW_SUBSCRIPTION_FAILED');
  process.exitCode = 1;
});
module.exports = { discover, admit, singlePrompt, runSingle, execute };
