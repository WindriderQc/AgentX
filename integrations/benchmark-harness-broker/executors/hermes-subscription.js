'use strict';

const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { fingerprint } = require('../contract');

const ADAPTER = 'hermes-subscription';
const API = 'hermes-codex-responses';
const VERSION = '1.0.0';
const ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
const targetId = ref => ADAPTER + '-' + fingerprint(ref).slice(0, 20);

function check(value, code) {
  if (!value) throw new Error('HERMES_SUBSCRIPTION_' + code);
}

// Discovery is local. Keep rotating credentials and unrelated models out of
// the immutable selection. A different account requires explicit publication.
function projectProfile({ configPath, agentId, ref }, descriptor) {
  check(path.isAbsolute(configPath || '') && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agentId || '')
    && /^openai\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(ref || ''), 'SETTINGS_INVALID');
  const { runtimeVersion, accountSha256, models } = descriptor;
  const matches = models.filter(model => 'openai/' + model.id === ref);
  check(descriptor.agentId === agentId && typeof runtimeVersion === 'string' && runtimeVersion
    && /^[a-f0-9]{64}$/.test(accountSha256) && matches.length === 1, 'DISCOVERY_MISMATCH');
  const { id, name, contextWindow, maxTokens } = matches[0];
  check(typeof id === 'string' && typeof name === 'string' && name.trim()
    && Number.isSafeInteger(contextWindow) && contextWindow > 0
    && Number.isSafeInteger(maxTokens) && maxTokens > 0, 'MODEL_INVALID');
  const model = { id, name, contextWindow, maxTokens };
  const proof = fingerprint({ agentId, runtimeVersion, accountSha256, model, endpoint: ENDPOINT, api: API, effort: 'low' });
  return { configPath, agentId, ref, runtimeVersion, model, fingerprint: proof };
}

function admit({ target, envelope, parameters, input }, profile) {
  check(target.id === targetId(profile.ref) && target.adapter.name === ADAPTER && target.adapter.version === VERSION
    && target.api.name === API && target.api.version === profile.runtimeVersion && target.mode === 'isolated_model'
    && target.billing === 'included' && target.tier === 'free_cloud' && target.pricing.kind === 'free'
    && target.capabilities.candidate === true && target.capabilities.judge === false && target.available === true
    && target.harness.name === 'hermes' && target.harness.version === profile.runtimeVersion
    && target.catalogFingerprint === profile.fingerprint && target.contextWindow === profile.model.contextWindow
    && target.model === profile.model.id && target.provider + '/' + target.model === profile.ref, 'TARGET_DRIFT');
  check(envelope.tools.allowed.length === 0 && envelope.budgets.maxTurns === 1 && envelope.budgets.maxToolCalls === 0
    && envelope.budgets.maxCostNanodollars === 0 && envelope.prompt.reference === 'benchmark.candidate.prompt'
    && typeof input.prompt === 'string' && input.prompt.trim() && envelope.prompt.fingerprint === fingerprint(input.prompt),
  'POLICY_INVALID');
  check(parameters.thinking === true && parameters.responseFormat === 'text'
    && ['temperature', 'topP', 'seed', 'reasoningMaxTokens'].every(k => parameters[k] == null)
    && Number.isSafeInteger(parameters.maxTokens) && parameters.maxTokens > 0 && parameters.maxTokens <= profile.model.maxTokens
    && Number.isSafeInteger(parameters.timeoutMs) && parameters.timeoutMs > 0 && parameters.timeoutMs <= envelope.budgets.maxDurationMs
    && envelope.selection.model.constraints.includes('inference-contract:' +
      fingerprint({ schema: 'agentx.benchmark-harness-invocation/v1', parameters })), 'PARAMETERS_INVALID');
}

async function* events(body, requireNames) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, pending = '';
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    check(bytes <= 8_000_000, 'STREAM_LIMIT');
    pending += decoder.decode(chunk, { stream: true });
    const records = pending.split(/\r?\n\r?\n/);
    pending = records.pop();
    for (const record of records) {
      const lines = record.split(/\r?\n/).filter(line => line && !line.startsWith(':'));
      if (!lines.length) continue;
      const names = lines.filter(line => line.startsWith('event:')).map(line => line.slice(6).trim());
      const values = lines.filter(line => line.startsWith('data:'));
      if (requireNames) check(names.length === 1 && values.length && lines.length === values.length + 1, 'STREAM_FRAMING');
      const data = values.map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = data === '[DONE]' ? null : JSON.parse(data);
      if (names.length) check(names.length === 1 && names[0] === event?.type, 'STREAM_EVENT');
      yield event;
    }
  }
  check(!(pending + decoder.decode()).trim(), 'STREAM_TRUNCATED');
}

async function readResponse(response, model) {
  check(response.status === 200 && response.body, 'REQUEST_FAILED');
  // Some subscription responses arrive with generic HTTP metadata. In
  // that case require named SSE frames and a single matching run end to end.
  const requireNames = !/^text\/event-stream\b/i.test(response.headers.get('content-type'));
  let completed, ended = false, runId;
  const items = new Map();
  for await (const event of events(response.body, requireNames)) {
    check(!ended, 'STREAM_DUPLICATE');
    if (event === null) { ended = true; continue; }
    if (requireNames) {
      if (!runId) {
        runId = event.response?.id;
        check(event.type === 'response.created' && typeof runId === 'string' && runId, 'STREAM_START');
      } else check(event.type !== 'response.created', 'STREAM_DUPLICATE');
      if (event.response || event.type === 'response.completed') check(event.response?.id === runId, 'STREAM_ID');
    }
    check(!completed && !['error', 'response.failed', 'response.incomplete'].includes(event.type)
      && !event.error && !/call|refusal/.test(event.type), 'STREAM_FAILED');
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      check(['reasoning', 'message'].includes(event.item?.type), 'UNEXPECTED_TOOL');
      if (event.type === 'response.output_item.done') {
        check(event.output_index === items.size, 'STREAM_ORDER');
        items.set(event.output_index, event.item);
      }
    }
    if (event.type === 'response.completed') completed = event.response;
  }
  check(completed?.status === 'completed' && !completed.error && !completed.incomplete_details
    && completed.model === model.id, 'RESULT_INVALID');
  // Codex may stream completed items separately instead of repeating them
  // on the terminal event. Never concatenate both representations.
  const output = completed.output?.length ? completed.output : [...items.values()];
  check(Array.isArray(output) && output.every(item => ['reasoning', 'message'].includes(item.type)), 'UNEXPECTED_TOOL');
  const visible = rows => rows.filter(item => item.type === 'message').map(item => {
    check(item.role === 'assistant' && item.status === 'completed' && Array.isArray(item.content)
      && item.content.every(block => block.type === 'output_text' && typeof block.text === 'string'), 'OUTPUT_INVALID');
    return item.content.map(block => block.text).join('');
  }).join('');
  const text = visible(output);
  check(text.trim() && (!items.size || visible([...items.values()]) === text), 'VISIBLE_FINAL_MISSING');
  const usage = completed.usage;
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
  check(['input_tokens', 'output_tokens', 'total_tokens'].every(k => Number.isSafeInteger(usage?.[k]) && usage[k] > 0)
    && usage.total_tokens === usage.input_tokens + usage.output_tokens
    && Number.isSafeInteger(cached) && cached >= 0 && cached <= usage.input_tokens, 'USAGE_UNVERIFIED');
  return { output: text, usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cacheReadTokens: cached, cacheWriteTokens: 0, turns: 1, toolCalls: 0 } };
}

async function execute(request, profile, client = require('../../hermes/subscription/client.cjs'), send = fetch) {
  admit(request, profile);
  const { envelope, target, parameters, input: { prompt } } = request;
  const started = Date.now();
  const signal = AbortSignal.timeout(parameters.timeoutMs);
  const descriptor = await client.describe(profile.configPath);
  check(fingerprint(projectProfile(profile, descriptor)) === fingerprint(profile), 'ACCOUNT_DRIFT');
  const payload = { model: profile.model.id, store: false, stream: true, instructions: '',
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], reasoning: { effort: 'low' } };
  check(await client.allowed(descriptor.core, send, signal) === true, 'BUDGET_DENIED');
  const auth = await client.headers(profile.configPath, descriptor);
  const account = auth['chatgpt-account-id'];
  check(typeof account === 'string' && account && createHash('sha256').update(account).digest('hex') === descriptor.accountSha256
    && /^Bearer \S+$/i.test(auth.authorization), 'ACCOUNT_DRIFT');
  // A refresh can take time. Recheck Core immediately before the only POST.
  check(await client.allowed(descriptor.core, send, signal) === true, 'BUDGET_DENIED');
  signal.throwIfAborted();
  const response = await send(ENDPOINT, { method: 'POST', signal, redirect: 'error',
    headers: { authorization: auth.authorization, 'chatgpt-account-id': account, 'content-type': 'application/json',
      accept: 'text/event-stream', 'OpenAI-Beta': 'responses=experimental', originator: 'hermes' },
    body: JSON.stringify(payload) });
  const { output, usage } = await readResponse(response, profile.model);
  signal.throwIfAborted();
  // The native endpoint has no caller-set generation cap. Count reasoning
  // against the acceptance budget in addition to visible output.
  check(usage.outputTokens <= parameters.maxTokens
    && usage.inputTokens + usage.outputTokens <= envelope.budgets.maxTokens, 'USAGE_EXCEEDED');
  const contextFingerprint = fingerprint({ role: 'user', text: prompt });
  const payloadFingerprint = fingerprint(payload), responseFingerprint = fingerprint(output);
  return { requestFingerprint: fingerprint({ targetFingerprint: target.fingerprint, envelopeFingerprint: envelope.fingerprint,
    promptFingerprint: envelope.prompt.fingerprint }), output, responseFingerprint, finishReason: 'stop', fallbackUsed: false,
    actual: { provider: target.provider, providerVersion: API, model: profile.model.id, modelVersion: 'unknown',
      harnessVersion: profile.runtimeVersion, adapterVersion: VERSION, environmentId: target.profile.id, environmentVersion: target.profile.version,
      environmentFingerprint: process.env.AGENTX_OBSERVED_PROFILE_FINGERPRINT, runtimeFingerprint: process.env.AGENTX_OBSERVED_RUNTIME_FINGERPRINT, modelDigest: null },
    execution: { source: 'hermes', mode: 'model', modelCalls: 1, toolsExecuted: 0,
      nativeReceiptFingerprint: fingerprint({ contextFingerprint, payloadFingerprint, responseFingerprint, usage, profile: profile.fingerprint }),
      targetFingerprint: profile.fingerprint, contextFingerprint, payloadFingerprint, reasoningEffort: 'low',
      outputLimitMode: 'verified-usage', providerMaxOutputTokens: profile.model.maxTokens,
      noMemory: true, noAgentPrompt: true, noTools: true, noRuntimeFallback: true, providerRoutingPinned: true,
      modelVersionSource: 'not-observed', upstreamProvider: null, costSource: 'runtime-estimate' },
    usage: { ...usage, durationMs: Date.now() - started } };
}

async function main() {
  check(process.argv[2] === '--profile' && process.argv[3], 'PROFILE_REQUIRED');
  const profile = JSON.parse(await readFile(process.argv[3], 'utf8'));
  const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
  process.stdout.write(JSON.stringify(await execute(JSON.parse(Buffer.concat(chunks)), profile)));
}
if (require.main === module) main().catch(error => {
  process.stderr.write(/^HERMES_SUBSCRIPTION_[A-Z_]+$/.test(error.message) ? error.message : 'HERMES_SUBSCRIPTION_FAILED');
  process.exitCode = 1;
});
module.exports = { ADAPTER, API, VERSION, targetId, projectProfile, execute };
