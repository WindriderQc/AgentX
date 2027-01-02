'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
const { fingerprint } = require('../contract');
const { sha256 } = require('../subscriptionFiles');
const { fixtureForEnvelope, stageFixture, verifyFixture } = require('../repoFixture');

const ALIAS = 'agentx-primary';
const ADAPTER = 'hermes-native';
const VERSION = '2';
const API = '/api/llm/benchmark/native';
const WORKER = path.join(__dirname, 'hermes-native.py');
const SANDBOX = '/usr/bin/bwrap';
const REFUSALS = ['UNKNOWN_TOOL', 'ARGUMENTS_INVALID', 'ARGUMENT_UNKNOWN', 'PATH_MISSING', 'PATH_OUTSIDE', 'HERMES_BLOCKED'];

function check(ok, code) {
  if (!ok) throw new Error('HERMES_NATIVE_' + code);
}

function toolPins(tools, version) {
  check(tools?.map(t => t.function?.name).join(',') === 'patch,read_file,write_file', 'TOOL_DRIFT');
  return tools.map(({ function: tool }) => ({ name: tool.name, version, schemaFingerprint: fingerprint(tool.parameters) }));
}

// Mount neither the broker's home/credentials nor the trusted grading baseline.
// Model messages cross a pipe. The child receives no admission headers or URL.
async function runHermes(runtime, workspace, initial, onTurn, onRefused) {
  const child = spawn(SANDBOX, [
    '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--ro-bind', '/etc/passwd', '/etc/passwd',
    '--ro-bind', '/etc/hosts', '/etc/hosts', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', runtime, runtime, '--ro-bind', WORKER, '/opt/native.py',
    ...(workspace ? ['--bind', workspace, '/work'] : ['--tmpfs', '/work']),
    '--chdir', '/work', '--', path.join(runtime, 'venv/bin/python'), '-IB', '/opt/native.py'
  ], { stdio: ['pipe', 'pipe', 'ignore'], env: { LANG: 'C.UTF-8', PATH: '/usr/bin:/bin', HOME: '/tmp/home',
    HERMES_HOME: '/tmp/hermes', HERMES_DISABLE_LAZY_INSTALLS: '1', TERM: 'dumb', TERMINAL_CWD: '/work' } });
  const exited = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', code => resolve(code));
  });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  const timeout = initial.describe ? setTimeout(() => child.kill('SIGKILL'), 60_000) : null;
  let result;
  try {
    const input = message => child.stdin.write(JSON.stringify(message) + '\n');
    input(initial);
    for await (const line of createInterface({ input: child.stdout })) {
      check(!result && Buffer.byteLength(line) <= 8_000_000, 'WORKER_PROTOCOL');
      const message = JSON.parse(line);
      if (message.kind === 'turn' && !initial.describe) input(await onTurn(message));
      else if (message.kind === 'refused' && !initial.describe) onRefused(message);
      else {
        check(message.kind === (initial.describe ? 'tools' : 'result'), 'WORKER_PROTOCOL');
        result = message;
      }
    }
    check((await exited) === 0 && result, 'WORKER_FAILED');
    return result;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode == null) child.kill('SIGKILL');
    await exited;
  }
}

// The model needs its own reasoning back between two tool calls.
function ollamaMessages(messages) {
  const names = new Map();
  return messages.map(({ role, content, tool_calls, tool_call_id, reasoning_content }) => {
    const row = { role, content: content || '' };
    if (reasoning_content?.trim()) row.thinking = reasoning_content;
    if (tool_calls?.length) row.tool_calls = tool_calls.map(call => {
      const { name, arguments: args } = call.function;
      names.set(call.id, name);
      return { function: { name, arguments: typeof args === 'string' ? JSON.parse(args) : args } };
    });
    if (role === 'tool') {
      check(names.has(tool_call_id), 'TOOL_HISTORY');
      row.tool_name = names.get(tool_call_id);
    }
    return row;
  });
}

// Record each refused call as it happens, so that a cell the broker later kills
// still shows them. The model invents unknown names: keep only a plain one.
function reportRefused({ tool, code }, write = line => process.stderr.write(line)) {
  check(REFUSALS.includes(code), 'WORKER_PROTOCOL');
  write(`HERMES_NATIVE_REFUSED ${/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool || '') ? tool : 'other'} ${code}\n`);
}

// Pass calls on as the model wrote them. The worker checks what Hermes is about to run.
function completion(body, usage) {
  const calls = (body.message.tool_calls || []).map(({ function: fn }, index) => {
    const args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments || {};
    return { id: 'call_' + usage.turns + '_' + index, type: 'function',
      function: { name: fn.name, arguments: JSON.stringify(args) } };
  });
  return { object: 'chat.completion', id: 'cell-' + usage.turns, created: Math.floor(Date.now() / 1000), model: ALIAS,
    choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content: body.message.content || '',
        ...(body.message.thinking && { reasoning_content: body.message.thinking }), ...(calls.length && { tool_calls: calls }) } }],
    usage: { prompt_tokens: body.prompt_eval_count, completion_tokens: body.eval_count,
      total_tokens: body.prompt_eval_count + body.eval_count } };
}

// Core answers once the whole reply is generated. Built-in fetch abandons a
// response whose headers take more than five minutes. The broker's cell
// deadline already bounds this call by ending the process.
function postTurn(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const request = (url.startsWith('https:') ? https : http).request(url, { method: 'POST', headers }, response => {
      const parts = [];
      response.on('data', part => parts.push(part));
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(parts), { status: response.statusCode, headers: response.headers })));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function coreTurn(profile, input, turn, usage, fetchImpl = postTurn) {
  const { target, runtimeClaims, parameters, envelope: { budgets } } = input;
  const { host, modelVersion, contextWindow, core } = profile;
  check(usage.turns < budgets.maxTurns, 'TURN_LIMIT');
  check(fingerprint(toolPins(turn.tools, profile.revision)) === fingerprint(target.nativePolicy.tools), 'TOOL_DRIFT');
  const res = await fetchImpl(core + API + '/chat', {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json',
      'x-agentx-benchmark-claims': JSON.stringify(runtimeClaims) },
    body: JSON.stringify({ host, model: ALIAS, modelVersion, contextWindow, parameters,
      messages: ollamaMessages(turn.messages), tools: turn.tools })
  });
  const body = await res.json();
  if (!res.ok && /^[A-Z_]{1,60}$/.test(body.code)) check(false, body.code);
  check(body.done_reason !== 'length', 'OUTPUT_TRUNCATED');
  check(res.ok && body.done === true
    && sha256(body.model) === modelVersion && res.headers.get('x-resolved-model') === body.model
    && res.headers.get('x-routed-host') === host && Number(res.headers.get('x-agentx-context-window')) === contextWindow,
  'ROUTE_DRIFT');
  check(Number.isSafeInteger(body.prompt_eval_count) && body.prompt_eval_count >= 0
    && Number.isSafeInteger(body.eval_count) && body.eval_count > 0 && body.eval_count <= parameters.maxTokens, 'USAGE_INVALID');
  usage.turns++;
  usage.inputTokens += body.prompt_eval_count;
  usage.outputTokens += body.eval_count;
  usage.toolCalls += body.message.tool_calls?.length || 0;
  check(usage.toolCalls <= budgets.maxToolCalls && usage.inputTokens + usage.outputTokens <= budgets.maxTokens, 'BUDGET_EXCEEDED');
  return completion(body, usage);
}

async function execute(profile, input, { worker = runHermes, onRefused = reportRefused, fetchImpl, env = process.env, cwd = process.cwd() } = {}) {
  const started = Date.now();
  const { target, envelope, runtimeClaims, parameters } = input;
  check(target.adapter.name === ADAPTER && target.mode === 'native_agent' && target.tier === 'local'
    && target.provider === 'ollama' && target.model === ALIAS && target.modelVersion === profile.modelVersion
    && target.contextWindow === profile.contextWindow && target.harness.version === profile.revision
    && target.catalogFingerprint === fingerprint(profile)
    && target.profile.fingerprint === env.AGENTX_OBSERVED_PROFILE_FINGERPRINT, 'PROFILE_DRIFT');
  check(runtimeClaims?.some(c => c.host === profile.host && c.budgetId), 'CLAIM_REQUIRED');
  const fixture = fixtureForEnvelope(envelope);
  const workspace = path.join(cwd, 'workspace');
  await fs.mkdir(workspace, { mode: 0o700 });
  const staged = fixture && stageFixture(fixture, workspace);
  const usage = { turns: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0 };
  const result = await worker(profile.runtime, workspace,
    { prompt: input.input.prompt, maxTokens: parameters.maxTokens, maxTurns: envelope.budgets.maxTurns },
    turn => coreTurn(profile, input, turn, usage, fetchImpl), message => onRefused(message));
  const { output } = result;
  // Hermes does not count the calls it answers or drops without running them, so
  // it may report fewer than Core metered. More would mean an unmetered call ran.
  check(usage.turns > 0 && usage.turns === result.turns && Number.isSafeInteger(result.toolCalls)
    && result.toolCalls >= 0 && result.toolCalls <= usage.toolCalls
    && typeof output === 'string' && output.trim(), 'RESULT_INVALID');
  const grade = staged && verifyFixture(staged, { model: target.model, timeoutMs: Math.min(30_000, parameters.timeoutMs) });
  return { requestFingerprint: fingerprint({ targetFingerprint: target.fingerprint, envelopeFingerprint: envelope.fingerprint,
    promptFingerprint: envelope.prompt.fingerprint }), output, responseFingerprint: fingerprint(output),
    finishReason: 'stop', fallbackUsed: false, ...grade, usage: { ...usage, durationMs: Date.now() - started },
    actual: { provider: target.provider, providerVersion: target.api.version,
      model: ALIAS, modelVersion: profile.modelVersion, harnessVersion: profile.revision,
      adapterVersion: target.adapter.version, environmentId: target.profile.id, environmentVersion: target.profile.version,
      environmentFingerprint: env.AGENTX_OBSERVED_PROFILE_FINGERPRINT, runtimeFingerprint: env.AGENTX_OBSERVED_RUNTIME_FINGERPRINT } };
}

if (require.main === module) (async () => {
  const profile = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  process.stdout.write(JSON.stringify(await execute(profile, JSON.parse(data))));
})().catch(error => {
  process.stderr.write(/^HERMES_NATIVE_[A-Z_]+$/.test(error.message) ? error.message : 'HERMES_NATIVE_EXECUTION_FAILED');
  process.exitCode = 1;
});

module.exports = { ADAPTER, VERSION, ALIAS, API, SANDBOX, WORKER, check, runHermes, toolPins, coreTurn, execute };
