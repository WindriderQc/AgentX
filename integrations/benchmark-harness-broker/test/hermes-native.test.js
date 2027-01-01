'use strict';

// Exercise the HTTP and process boundaries with scripted replies. No model,
// installed Hermes, operator profile, database or active claim is required.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerBenchmarkNative } = require('../../../core/integrations/runtime-bridges/benchmark-native');
const budgets = require('../../../core/src/services/benchmarkCellBudget');
const { normalizeWorkerEnvelope } = require('../../../shared/workerContract');
const { normalizeBenchmarkTarget, normalizeHarnessExecutionResponse } = require('../../../shared/benchmarkTargetContract');
const { nativeHarnessHost } = require('../../../benchmark/src/services/benchmark/nativeHarnessHost');
const { loadRepoTasks } = require('../../../benchmark/src/services/qualification/repoTaskFixtures');
const { modelFailure } = require('../../../benchmark/src/services/qualification/thinkingTrial');
const { createBroker } = require('../broker');
const { normalizeTarget, fingerprint } = require('../contract');
const { materialize, validateNative, readPin } = require('../materialize-hermes-native');
const { ALIAS, API, coreTurn, toolPins } = require('../executors/hermes-native');
const { sha256 } = require('../subscriptionFiles');
const host = 'http://test-host:11434';
const claim = { host, claimBatchId: 'pilot', claimGeneration: 'claim', workloadAdmissionId: 'admission', workloadGeneration: 'generation' };
const model = 'synthetic', contextWindow = 32768, revision = 'b'.repeat(40);
const tools = ['patch', 'read_file', 'write_file'].map(name => ({ type: 'function',
  function: { name, parameters: { properties: { path: {}, content: {} } } } }));

const FIX = 'module.exports = (a, b) => a + b;';
const callTool = (name, args) => ({ function: { name, arguments: args } });

async function bridge(t, { repair = FIX, replies } = {}) {
  replies ||= [{ thinking: 'The sign is wrong.', tool_calls: [callTool('write_file', { path: 'src/sum.js', content: repair })] },
    { content: 'Fixed.' }];
  budgets.resetForTests();
  const calls = [];
  const pins = [{ model: 'embedding', contextSize: 0 }, { model, contextSize: contextWindow }];
  const runtimeServices = {
    routing: { getEffectiveSnapshot: async () => ({ hostPreferences: [{ hostUrl: host, pinnedModels: pins }] }) },
    benchmarkCellBudgets: budgets,
    inference: { execute: async (request, options) => {
      calls.push({ request, options });
      const message = { role: 'assistant', content: '', ...replies[calls.length - 1] };
      return { ok: true, body: { model, message, done: true, eval_count: 15, prompt_eval_count: 26 },
        metadata: { model, hostUrl: host, options: { num_ctx: contextWindow } } };
    } }
  };
  const routes = {};
  registerBenchmarkNative({ express: { Router: () => ({
    get: (route, handler) => { routes.GET = handler; }, post: (route, handler) => { routes.POST = handler; }
  }) }, runtimeServices });
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    req.body = body && JSON.parse(body);
    req.query = Object.fromEntries(new URL(req.url, 'http://test').searchParams);
    req.get = key => req.headers[key];
    res.set = (name, value) => res.setHeader(name, value);
    res.status = code => { res.statusCode = code; return res; };
    res.json = data => res.end(JSON.stringify(data));
    await routes[req.method](req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { core: 'http://127.0.0.1:' + server.address().port, calls, pins };
}

async function openBudget(overrides = {}) {
  return budgets.open({ principal: 'benchmark-service', cellId: 'pilot', envelopeFingerprint: 'e'.repeat(64),
    targetFingerprint: 'a'.repeat(64), claims: [claim], maxTurns: 2, maxToolCalls: 1, maxTokens: 100000, ttlMs: 60000,
    ...overrides }, { verifyClaims: async () => {} });
}

test('Core blocks stale, ambiguous and unclaimed hosts and never calls inference on an exhausted cell', async t => {
  const { core, calls, pins } = await bridge(t);
  const pin = await readPin(core, host);
  const { budgetId } = await openBudget({ maxTurns: 1 });
  const call = (override = {}, claims = [{ ...claim, budgetId }]) => fetch(core + API + '/chat', {
    method: 'POST', headers: { 'x-agentx-benchmark-claims': JSON.stringify(claims) },
    body: JSON.stringify({ ...pin, model: ALIAS, parameters: { maxTokens: 64, thinking: false }, tools,
      messages: [{ role: 'user', content: 'synthetic' }], ...override })
  });
  assert.equal((await call({ host: 'http://other:11434' })).status, 409);
  assert.equal((await call({}, [])).status, 409);
  assert.equal((await call({}, [{ ...claim, budgetId, host: 'http://other:11434' }])).status, 409);
  assert.equal((await call({ modelVersion: 'c'.repeat(64) })).status, 409);
  assert.equal((await call({ contextWindow: 4096 })).status, 409);
  pins.push({ model: 'second', contextSize: 1 });
  assert.equal((await call()).status, 409);
  pins.pop();
  assert.equal(calls.length, 0);
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 409);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options.benchmarkClaims, [{ ...claim, budgetId }]);
  assert.equal(calls[0].options.hostUrl, host);
  assert.equal(calls[0].request.model, model);
  assert.deepEqual(calls[0].request.options, { num_ctx: contextWindow, num_predict: 64 });
  const counts = budgets.close(budgetId, { principal: 'benchmark-service' });
  assert.equal(counts.exhaustedBy, 'turns');
  assert.equal(counts.refusedCalls, 1);
});

// Run the shipped worker against a scripted stand-in for Hermes' tool loop. It
// keeps the order the worker relies on: repair unknown names, then execute.
const WORKER_HOST = `#!/usr/bin/python3
import json, os, runpy, sys, types
class Message:
    def __init__(self, raw):
        self.raw = raw
        self.tool_calls = [types.SimpleNamespace(id=c["id"], function=types.SimpleNamespace(**c["function"]))
                           for c in raw.get("tool_calls", [])]
class AIAgent:
    def __init__(self, **options):
        self.tools = json.loads('${JSON.stringify(tools)}')
        self.ran = 0
    def _repair_tool_call(self, name):
        return {"Write_File": "write_file"}.get(name)
    def _execute_tool_calls(self, message, messages, task, count=0):
        for call in message.tool_calls:
            args = json.loads(call.function.arguments)
            self.ran += 1
            open(args["path"], "w").write(args.get("content", ""))
            messages.append({"role": "tool", "tool_call_id": call.id, "content": "ok"})
    def run_conversation(self, prompt):
        messages, turns = [{"role": "user", "content": prompt}], 0
        while True:
            message = self._interruptible_api_call({"model": "agentx-primary", "tools": self.tools, "messages": messages})
            turns += 1
            messages.append(message.raw)
            if not message.tool_calls:
                break
            known = []
            for call in message.tool_calls:
                if call.function.name not in self.valid_tool_names:
                    call.function.name = self._repair_tool_call(call.function.name) or call.function.name
                if call.function.name in self.valid_tool_names:
                    known.append(call)
                else:
                    messages.append({"role": "tool", "tool_call_id": call.id, "content": "no such tool"})
            message.tool_calls = known
            self._execute_tool_calls(message, messages, "task", turns)
        state = dict.fromkeys(["failed", "partial", "interrupted", "user_intervened", "served_model"])
        tally = {"tool_calls_attempted": self.ran, "tool_calls_refused": 0, "tool_calls_refused_names": []} if self.ran else {}
        return {**state, **tally, "completed": True, "provider": "custom", "requested_model": "agentx-primary",
                "model": "agentx-primary", "final_response": message.raw["content"], "api_calls": turns}
class ChatCompletion:
    model_validate = staticmethod(lambda reply: Message(reply["choices"][0]["message"]))
sys.modules["run_agent"] = types.SimpleNamespace(AIAgent=AIAgent)
for name in ["openai", "openai.types", "openai.types.chat"]:
    sys.modules[name] = types.SimpleNamespace(ChatCompletion=ChatCompletion)
runpy.run_path("/opt/native.py", run_name="__main__")
`;

async function installation(t, core, program) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-test-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const runtime = path.join(root, 'runtime'), catalogPath = path.join(root, 'catalog.json');
  for (const name of ['workspace/run_agent.py', 'workspace/agent/agent_init.py', 'workspace/agent/conversation_loop.py',
    'workspace/agent/turn_api_call.py', 'workspace/agent/chat_completion_helpers.py',
    'workspace/agent/tool_executor.py', 'workspace/tools/file_tools.py', 'revision', 'venv/bin/python']) {
    const file = path.join(runtime, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, revision);
  }
  const python = path.join(runtime, 'venv/bin/python');
  await fs.writeFile(python, program || `#!/usr/bin/python3
import json, os, sys
request = json.loads(input())
assert os.getcwd() == "/work"
assert not os.path.exists("test/hidden.js")
assert "runtimeClaims" not in request
tools = json.loads('${JSON.stringify(tools)}')
def send(**msg):
    print(json.dumps(msg), flush=True)
if request.get("describe"):
    send(kind="tools", tools=tools)
    sys.exit()
messages = [{"role":"user", "content":request["prompt"]}]
send(kind="turn", tools=tools, messages=messages)
reply = json.loads(input())["choices"][0]["message"]
call = reply["tool_calls"][0]
args = json.loads(call["function"]["arguments"])
open(args["path"], "w").write(args["content"])
messages.extend([reply, {"role":"tool", "tool_call_id":call["id"], "content":"ok"}])
send(kind="turn", tools=tools, messages=messages)
send(kind="result", output=json.loads(input())["choices"][0]["message"]["content"], turns=2, toolCalls=1)
`);
  await fs.chmod(python, 0o700);
  await fs.writeFile(catalogPath, JSON.stringify({ schema: 'agentx.benchmark-harness-catalog/v1', targets: [] }), { mode: 0o600 });
  const options = { catalogPath, core, host, runtime };
  const result = await materialize(options);
  const entry = JSON.parse(await fs.readFile(catalogPath)).targets[0];
  assert.equal(entry.target.fingerprint, result.fingerprint);
  await validateNative(entry);
  return { root, options, entry };
}

async function runCell(t, options, thinking) {
  const { maxTurns = 2, maxToolCalls = 1, timeoutMs = 30000 } = options;
  const { core, calls } = await bridge(t, options);
  const { root, options: installed, entry } = await installation(t, core, options.program);
  const broker = createBroker({ configPath: installed.catalogPath, ledgerPath: path.join(root, 'ledger'), auditPath: path.join(root, 'audit') });
  const target = normalizeBenchmarkTarget(entry.target);
  assert.deepEqual(target, entry.target);
  assert.equal(nativeHarnessHost(target), host);
  assert.equal((await materialize(installed)).changed, false);
  const task = loadRepoTasks().find(t => t.id === 'sum-sign');
  const prompt = 'repair', policy = target.nativePolicy;
  const envelope = normalizeWorkerEnvelope({
    schema: 'agentx.worker-envelope/v1', schemaVersion: 1, task: { id: 'pilot', correlationId: 'pilot' },
    work: { reference: 'benchmark.candidate.cell' }, workspace: { kind: 'ephemeral', id: 'pilot' },
    dataClassification: 'internal', executionProfile: 'native-ceiling',
    selection: { harness: { id: 'hermes', version: revision },
      model: { id: ALIAS, version: target.modelVersion, provider: 'ollama', constraints: ['native-agent',
        'repo-fixture:' + task.id + ':' + task.fixtureFingerprint] } },
    prompt: { reference: 'benchmark.candidate.prompt', fingerprint: fingerprint(prompt) },
    tools: { allowed: policy.tools },
    budgets: { maxDurationMs: 30000, maxTokens: 100000, maxTurns, maxToolCalls, maxCostNanodollars: 0 },
    policies: {
      filesystem: { mode: policy.filesystemMode, allowedOperations: policy.allowedOperations, workspaceOnly: true },
      network: { mode: 'allowlist', allowedDestinations: policy.networkDestinations },
      output: { mode: 'result_only', maxBytes: 100000, publicProjection: 'allowlist_only' }
    }, resultContract: { format: 'text', requiredEvidence: ['patch', 'artifact', 'tests'] }
  });
  const { budgetId } = await openBudget({ targetFingerprint: target.fingerprint, envelopeFingerprint: envelope.fingerprint,
    maxTurns, maxToolCalls });
  const result = await broker.execute({ schema: 'agentx.harness-execution/v1', schemaVersion: 1, batchId: 'pilot',
    requestId: envelope.task.id, batchFingerprint: fingerprint('pilot'), role: 'candidate',
    target, envelope, input: { prompt }, runtimeClaims: [{ ...claim, budgetId }],
    parameters: { maxTokens: 64, timeoutMs, thinking } });
  return { broker, budgetId, calls, entry, envelope, installed, result, target };
}

test('the real broker meters two sandboxed turns, verifies a hidden test, preserves fingerprints and rejects pin drift', async t => {
  const { broker, budgetId, calls, entry, envelope, installed, result, target } = await runCell(t, {}, false);
  const { receipt } = normalizeHarnessExecutionResponse(result, { target, envelope });
  const counts = budgets.close(budgetId, { principal: 'benchmark-service' });
  assert.equal(calls[1].request.messages.at(-1).tool_name, 'write_file');
  assert.equal(counts.turns, 2);
  for (const key of ['turns', 'toolCalls', 'inputTokens', 'outputTokens']) assert.equal(counts[key], receipt.usage[key]);
  assert.equal(receipt.evidence.tests[0].status, 'passed');
  assert.equal(receipt.identity.model.name, ALIAS);
  assert.equal(receipt.identity.model.version, sha256(model));
  await fs.writeFile(path.join(installed.runtime, 'workspace/tools/file_tools.py'), 'drift');
  await assert.rejects(broker.catalog(), /changed/);
  await assert.rejects(validateNative(entry), /PROFILE_DRIFT/);
});

test('a thinking cell replays its reasoning, and a wrong repair is a model failure rather than an outage', async t => {
  const { calls, budgetId, envelope, result, target } = await runCell(t, { repair: 'module.exports = () => 0;' }, true);
  assert.deepEqual(calls.map(call => call.request.think), [true, true]);
  assert.equal(calls[1].request.messages.at(-2).thinking, 'The sign is wrong.');
  let failure;
  try { normalizeHarnessExecutionResponse(result, { target, envelope }); } catch (error) { failure = error; }
  assert.equal(failure.code, 'HARNESS_EXECUTION_FAILED');
  assert.equal(modelFailure(failure), 'tests_failed');
  assert.equal(budgets.close(budgetId, { principal: 'benchmark-service' }).turns, 2);
});

test('a refused call is answered and recorded, and the cell can still pass', async t => {
  const fix = args => callTool('write_file', { path: 'src/sum.js', content: FIX, ...args });
  const { calls, budgetId, envelope, result, target } = await runCell(t, { program: WORKER_HOST, maxTurns: 4, maxToolCalls: 10, replies: [
    { tool_calls: [callTool('terminal', { command: 'ls' }), callTool('bad name!', {}), fix({ path: '../outside' }), fix({ path: '/tmp/outside' }), fix({ path: '~/outside' })] },
    { tool_calls: [fix({ path: undefined }), fix({ mode: 'replace' }), fix({ path: 'src/sum.js', content: 'broken' })] },
    { tool_calls: [callTool('Write_File', { path: 'src/../../outside' }), callTool('Write_File', { path: '/work/src/sum.js', content: FIX })] },
    { content: 'Fixed.' }
  ] }, false);
  const { receipt } = normalizeHarnessExecutionResponse(result, { target, envelope });
  assert.deepEqual(receipt.toolErrors, [
    { tool: 'other', code: 'UNKNOWN_TOOL', count: 1 }, { tool: 'terminal', code: 'UNKNOWN_TOOL', count: 1 },
    { tool: 'write_file', code: 'ARGUMENT_UNKNOWN', count: 1 }, { tool: 'write_file', code: 'PATH_MISSING', count: 1 },
    { tool: 'write_file', code: 'PATH_OUTSIDE', count: 4 }
  ].sort((a, b) => JSON.stringify([a.code, a.tool]).localeCompare(JSON.stringify([b.code, b.tool]))));
  assert.equal(receipt.evidence.tests[0].status, 'passed');
  const answers = calls[1].request.messages.filter(message => message.role === 'tool').map(message => message.content);
  assert.equal(answers.length, 5);
  assert.match(answers[2], /Call not run: `path` must stay inside the project/);
  const counts = budgets.close(budgetId, { principal: 'benchmark-service' });
  assert.equal(counts.toolCalls, 10);
  assert.equal(receipt.usage.toolCalls, 10);
});

test('a cell that keeps making refused calls stops at its limit and still reports them', async t => {
  const replies = Array(3).fill({ tool_calls: [callTool('write_file', { path: '/etc/outside', content: '' })] });
  const error = await runCell(t, { program: WORKER_HOST, maxToolCalls: 10, replies }, false).catch(failure => failure);
  assert.equal(error.code, 'EXECUTOR_FAILED');
  assert.match(error.message, /HERMES_NATIVE_TURN_LIMIT/);
  assert.deepEqual(error.toolErrors, [{ tool: 'write_file', code: 'PATH_OUTSIDE', count: 2 }]);
});

test('a truncated reply has its own failure and the default transport accepts a Core reply', async t => {
  const profile = { host, core: 'http://core.test', modelVersion: sha256(model), revision, contextWindow };
  const input = { parameters: { maxTokens: 64 }, target: { nativePolicy: { tools: toolPins(tools, revision) } },
    runtimeClaims: [claim], envelope: { budgets: { maxTurns: 2, maxTokens: 1000, maxToolCalls: 1 } } };
  const usage = { turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
  const headers = { 'x-resolved-model': model, 'x-routed-host': host, 'x-agentx-context-window': String(contextWindow) };
  const body = { model, done: true, eval_count: 5, prompt_eval_count: 10, message: { content: 'Done.' } };
  await assert.rejects(coreTurn(profile, input, { tools, messages: [] }, usage,
    async () => Response.json({ ...body, done_reason: 'length' }, { headers })), /OUTPUT_TRUNCATED/);
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(200, headers).end(JSON.stringify(body)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const reply = await coreTurn({ ...profile, core: 'http://127.0.0.1:' + server.address().port }, input, { tools, messages: [] }, usage);
  assert.equal(reply.choices[0].message.content, 'Done.');
  assert.equal(Object.hasOwn(reply.choices[0].message, 'reasoning_content'), false);
});

test('the publisher removes only the two explicitly pinned native entries and keeps subscription metadata intact', async t => {
  const { core } = await bridge(t);
  const { options, entry } = await installation(t, core);
  const subscription = { ...entry, target: normalizeTarget({ ...entry.target, id: 'subscription',
    adapter: { name: 'hermes-subscription', version: '1' }, mode: 'isolated_model' }),
    attestations: { noMemory: true, noTools: true, noFallback: true, noFanOut: true, noDelivery: true, ephemeralSession: true } };
  const previous = normalizeTarget({ ...entry.target, harness: { name: 'openclaw', version: '1' }, id: 'old' });
  const disabled = normalizeTarget({ ...previous, id: 'old-cloud', tier: 'free_cloud', pricing: { kind: 'free' }, available: false });
  const before = JSON.stringify({ schema: 'agentx.benchmark-harness-catalog/v1', targets: [{ target: previous }, subscription, { target: disabled }] });
  await fs.writeFile(options.catalogPath, before);
  await assert.rejects(materialize({ ...options, replaceFingerprint: previous.fingerprint }), /REPLACEMENT_MISMATCH/);
  assert.equal(await fs.readFile(options.catalogPath, 'utf8'), before);
  const result = await materialize({ ...options, replaceFingerprint: previous.fingerprint, disabledFingerprint: disabled.fingerprint });
  assert.equal(result.priorSha256, sha256(before));
  assert.deepEqual(JSON.parse(await fs.readFile(options.catalogPath)).targets, [subscription, entry]);
});

test('no tool call may pass its limit before dispatch', async () => {
  const profile = { host, core: 'http://core.test', modelVersion: sha256(model), revision, contextWindow };
  const budget = { maxTurns: 2, maxTokens: 100, maxToolCalls: 0 };
  const input = { parameters: { maxTokens: 64 }, target: { nativePolicy: { tools: toolPins(tools, revision) } },
    runtimeClaims: [claim], envelope: { budgets: budget } };
  await assert.rejects(coreTurn(profile, input, { tools, messages: [] },
    { turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }, async () => Response.json({
      model, done: true, eval_count: 5, prompt_eval_count: 10, message: {
        tool_calls: [callTool('write_file', { path: 'src/sum.js' })] }
    }, { headers: { 'x-resolved-model': model, 'x-routed-host': host, 'x-agentx-context-window': String(contextWindow) } })),
  /BUDGET_EXCEEDED/);
});
