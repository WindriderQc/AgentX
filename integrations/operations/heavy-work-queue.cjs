#!/usr/bin/env node
'use strict';

// Operator entrance for coding sessions. Only named existing executors; no
// arbitrary command, URL or shell is taken from a queued request.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const ROOT = path.resolve(__dirname, '../..');
const { planId, planRef, batchRequest } = require('../../shared/benchmarkBatchPlan.cjs');
const ACTIONS = new Set(['list', 'show', 'submit', 'reserve', 'cancel', 'run', 'begin-operator', 'finish-operator', 'reconcile', 'migrate', 'archive', 'recover', 'island-watch', 'island-settle', 'photo-status', 'photo-pause', 'photo-resume']);

function parse(argv) {
  const [action, ...args] = argv;
  if (!ACTIONS.has(action)) throw new Error(`Use: ${[...ACTIONS].join(', ')}`);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!/^--[a-z-]+$/.test(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Options need --name value');
    const key = args[i].slice(2);
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate --${key}`);
    options[key] = args[i + 1];
  }
  const allowed = ['core', 'actor', 'id', 'file', 'revision', 'start', 'priority', 'sha256', 'benchmark', 'dispatch-id', 'receipt', 'confirmation', 'when'];
  if (Object.keys(options).some(key => !allowed.includes(key))) throw new Error('Unsupported option');
  const core = options.core || process.env.AGENTX_CORE_URL;
  if (!core) throw new Error('--core or AGENTX_CORE_URL required; use the instance operator address');
  const url = new URL(core);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Core needs an HTTP(S) origin');
  if (!['list', 'show', 'photo-status'].includes(action) && !options.actor) throw new Error('--actor required');
  if (['show', 'reserve', 'cancel', 'run', 'begin-operator', 'finish-operator', 'reconcile', 'recover', 'island-watch', 'island-settle'].includes(action) && !/^[a-f0-9-]{36}$/.test(options.id || '')) throw new Error('--id needs a queue request UUID');
  if (['photo-pause', 'photo-resume'].includes(action)
    && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(options.id || ''))
    throw new Error('--id needs one photo control request UUID');
  if (action.startsWith('photo-')) {
    const fields = ['core', 'actor', 'benchmark', ...(action !== 'photo-status' ? ['id', 'revision'] : []),
      ...(action === 'photo-resume' ? ['confirmation'] : [])];
    if (Object.keys(options).some(key => !fields.includes(key))) throw new Error('Unsupported photo control option; no timed resume is accepted');
  }
  return { action, options, core: url.origin };
}
async function json(url, { body, actor = 'operator', fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const response = await fetchImpl(url, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'x-service-caller': actor, 'x-agentx-caller': 'operator' },
    signal: AbortSignal.timeout(timeoutMs), ...(body !== undefined && { body: JSON.stringify(body) }) });
  const answer = await response.json();
  if (!response.ok || answer.ok === false || answer.status === 'error') {
    throw Object.assign(new Error(answer.message || answer.error || `HTTP ${response.status}`), { status: response.status, body: answer });
  }
  return answer.data ?? answer;
}
function checkPlan(job, receiptsDir = process.env.AGENTX_ACTION_RECEIPTS_DIR) {
  if (!receiptsDir) throw new Error('Benchmark execution requires AGENTX_ACTION_RECEIPTS_DIR');
  const ref = job.executor.plan;
  const saved = JSON.parse(fs.readFileSync(path.join(receiptsDir, 'benchmark-batch', `${planId(ref)}.json`), 'utf8'));
  if (saved.contract !== 'agentx.benchmark-batch-plan/v1' || saved.ref !== ref || planRef(planId(ref), saved.request) !== ref
    || !isDeepStrictEqual(batchRequest(saved.request, { judgeRequired: true }), batchRequest(job.executor.request, { judgeRequired: true }))) {
    throw new Error('The local prepared plan differs from this queue request');
  }
  return saved;
}
async function benchmarkStart(job, { actor, benchmark, assertDispatch, assertLease }) {
  const maintenance = require('../../scripts/maintenance-actions.cjs');
  const config = maintenance.instance(process.env, { mutating: true });
  let options = { actor, plan: job.executor.plan };
  if (job.executor.prepare === true) {
    const r = job.executor.request;
    options = { actor, host: r.host, model: r.model, categories: r.categories.join(','),
      levels: (r.levels || [1, 2, 3, 4, 5]).join(','), repeats: String(r.repeats || 1),
      'judge-host': r.judgeHost, 'judge-model': r.judgeModel,
      ...(r.name && { name: r.name }), ...(r.tag && { tag: r.tag }) };
    await assertDispatch();
  }
  return require('../../scripts/maintenance-benchmark.cjs').ACTIONS[job.executor.prepare === true ? 'benchmark-batch-prepare' : 'benchmark-batch-start']({
    benchmark, http: maintenance.http, receiptsDir: config.receiptsDir,
    options, ActionError: maintenance.ActionError, takeLead: assertLease,
    beforeDispatch: async () => {
      await assertDispatch();
      assertLease(); // Recheck ownership after preflight, immediately before the native mark.
    }
  });
}
function islandDeps(core, { actor, benchmark, fetchImpl = fetch, island = {} } = {}) {
  return { core, actor, request: url => json(url, { actor, fetchImpl }),
    report: (id, body) => json(`${benchmark}/api/island/runs/${id}/report`, { actor, body, fetchImpl }), ...island };
}
async function runJob(job, client, { actor, benchmark, benchmarkExecutor = benchmarkStart, fetchImpl = fetch, core, island }) {
  // Island runs: a named runner, the operator receipt protocol (docs/ISLAND.md).
  if (job.kind === 'other' && job.executor?.mode === 'island') {
    return require('./island-executor.cjs').runIsland(job, client, islandDeps(core, { actor, benchmark, fetchImpl, island }));
  }
  if (!['benchmark', 'profiler', 'image'].includes(job.kind) || job.executor?.mode === 'image-operation') {
    throw new Error('Use the native image dispatcher or the explicit begin-operator protocol; no dispatch was recorded');
  }
  const dispatch = assertLease => dispatchJob(job, client, { actor, benchmark, benchmarkExecutor, fetchImpl, assertLease });
  if (job.kind !== 'benchmark' || benchmarkExecutor !== benchmarkStart) return dispatch();

  // A local lease conflict must leave the queue reservation untouched. Preparation
  // and reconciliation of an existing launch never need a new launch grant.
  const maintenance = require('../../scripts/maintenance-actions.cjs');
  const config = maintenance.instance(process.env, { mutating: true });
  if (job.executor.prepare === true || checkPlan(job, config.receiptsDir).launch) {
    return dispatch(() => { throw new Error('A new Benchmark launch requires a maintenance lease'); });
  }
  const holder = maintenance.acquireLead(config.leadFile, actor, `Queue ${job.id}: benchmark-batch-start ${job.executor.plan}`,
    new Date(), maintenance.automaticScope('benchmark-batch-start'));
  let result, failure;
  try {
    result = await dispatch(() => {
      const held = maintenance.readLead(config.leadFile).grants.some(g => g.actor === actor && g.leaseId === holder.leaseId);
      if (!held) throw new Error('Benchmark maintenance lease ownership changed');
    });
  } catch (error) { failure = error; }
  // Keep the native identity and the Core verdict even when cleanup fails.
  try {
    if (!maintenance.releaseLead(config.leadFile, holder, `Queue ${job.id}: read native plan and Core receipts for outcome.`)) {
      throw new Error('Lease ownership changed');
    }
  } catch (error) {
    const warning = { leaseReleaseError: error.message, maintenance: { leaseId: holder.leaseId, resources: holder.resources } };
    if (failure) Object.assign(failure, warning);
    else result = { ...result, ...warning };
  }
  if (failure) throw failure;
  return result;
}
async function dispatchJob(job, client, { actor, benchmark, benchmarkExecutor, fetchImpl, assertLease }) {
  const begun = await client(`/${job.id}/begin`, { expectedRevision: job.revision });
  const assertDispatch = () => client(`/${job.id}/assert-dispatch`, { dispatchId: begun.dispatchId });
  let operationId;
  try {
    if (job.kind === 'benchmark') {
      const result = await benchmarkExecutor(begun, { actor, benchmark, assertDispatch, assertLease });
      if (begun.executor.prepare === true) {
        operationId = result.plan;
        const saved = await client(`/${job.id}/prepared`, { dispatchId: begun.dispatchId, plan: result.plan });
        if (saved.state !== 'completed') throw new Error('Prepared plan retained; native resource release still needs reconciliation');
        return saved;
      }
      operationId = result.batchId;
    } else if (job.kind === 'profiler') {
      await assertDispatch();
      const result = await json(`${benchmark}/api/profiler/pipeline/profile-host`, { actor, fetchImpl,
        body: { ...begun.executor, queueRequestId: begun.id, queueDispatchId: begun.dispatchId }, timeoutMs: 5 * 60000 });
      operationId = result.queueId;
    } else if (job.kind === 'image') {
      await assertDispatch();
      const result = await client.image({ ...begun.executor, queueRequestId: begun.id, queueDispatchId: begun.dispatchId });
      operationId = result.operation?.id;
    } else throw new Error('No supported executor');
    if (typeof operationId !== 'string' || !operationId) throw new Error('Executor returned no operation identity');
    return await client(`/${job.id}/record`, { dispatchId: begun.dispatchId, state: 'running', operationId });
  } catch (error) {
    const nativeRefusal = require('../../shared/queueLaunchReceipt.cjs').readRefusal(error.body, begun);
    if (!operationId && !(job.kind === 'benchmark' && begun.executor.prepare === true) && (error.notStarted === true || nativeRefusal)) {
      if (nativeRefusal) { error.code = nativeRefusal.code; error.message = nativeRefusal.reason; }
      const saved = await require('./queue-outcome.cjs').recordRefusal(begun, begun.dispatchId, error, client);
      if (saved) throw Object.assign(error, { queueId: job.id, outcome: 'refused' });
    }
    if (!operationId && job.kind === 'benchmark' && begun.executor.prepare === true
      && error.outcome === 'refused' && error.preparationNotStarted === true) {
      let current;
      try {
        current = await client(`/${job.id}/prepared`, { dispatchId: begun.dispatchId,
          refusal: { code: error.details?.code, reason: String(error.message).slice(0, 1000) } });
      } catch {
        // The receipt may have committed before the reply was lost. Read the
        // same dispatch; never repeat the preparation or infer release.
        try { current = await client(`/${job.id}`); } catch { /* Remains fenced below. */ }
      }
      if (current?.state === 'failed' && current.preparationRefusal?.dispatchId === begun.dispatchId
        && current.releaseReceipt?.authority === 'operator-preparation-refusal') {
        throw Object.assign(error, { queueId: job.id });
      }
    }
    // A producer can persist the refusal before losing the launch reply.
    if (!operationId) {
      try {
        const current = await client(`/${job.id}`);
        if (current?.state === 'failed' && current.dispatchId === begun.dispatchId && current.launchRefusal?.dispatchId === begun.dispatchId) {
          throw Object.assign(new Error(current.launchRefusal.reason), { outcome: 'refused', queueId: job.id });
        }
      } catch (readError) { if (readError.outcome === 'refused') throw readError; }
    }
    if (operationId) {
      try {
        const current = await client(`/${job.id}`);
        if (current.operation?.id === operationId && ['running', 'completed', 'failed', 'cancelled'].includes(current.state)
          && (begun.executor.prepare !== true || current.state === 'completed')) return current;
      } catch { /* Lost bookkeeping response remains ambiguous. */ }
    }
    // A lost response is never permission to repeat a launch. The pre-effect
    // queue mark survives even when this final write also loses its answer.
    try { await client(`/${job.id}/record`, { dispatchId: begun.dispatchId, state: 'uncertain', reason: String(error.message).slice(0, 1000) }); }
    catch { /* Read the same durable queue identity, never rerun. */ }
    throw Object.assign(new Error(`Queue ${job.id} requires reconciliation: ${error.message}`), { queueId: job.id, outcome: 'uncertain' });
  }
}
// A fresh native claim can arrive between release observation and the terminal
// CAS. Retry only that explicit refusal with the same dispatch and receipt.
async function finishOperator(client, id, body, sleep) {
  const endpoint = `/${id}/operator-finish`;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client(endpoint, body);
    } catch (error) {
      if (error.status !== 409
        || error.message !== 'Native runtime authority remains held; reconcile it through its owner first') throw error;
      // Bounded waiting is observation only. Do not reacquire, cancel or clear
      // a native claim. The terminal API remains the final authority.
      let released = false;
      for (let probe = 0; probe < 3 - attempt; probe++) {
        await sleep(2000);
        const r = await client(`/${id}/operator-release?dispatchId=${encodeURIComponent(body.dispatchId)}`);
        if (r.contract !== 'agentx.operator-release/v1' || r.authority !== 'core.runtime-coordination'
          || r.queueRequestId !== id || r.dispatchId !== body.dispatchId || typeof r.runtimeReleased !== 'boolean') throw error;
        if (r.runtimeReleased) { released = true; break; }
      }
      if (!released) throw error;
    }
  }
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const { action, options, core } = parse(argv);
  const base = `${core}/api/cluster/schedule/work-queue`;
  const client = (suffix = '', body) => json(base + suffix, { actor: options.actor, body, fetchImpl: deps.fetchImpl });
  client.image = body => json(`${core}/api/images/operations`, { actor: options.actor, body, fetchImpl: deps.fetchImpl, timeoutMs: 5 * 60000 });
  const revision = () => {
    if (!/^\d+$/.test(options.revision || '')) throw new Error('--revision required; read the request first');
    return Number(options.revision);
  };
  if (action === 'list') return client();
  if (action === 'show') return client(`/${options.id}`);
  if (action.startsWith('photo-')) {
    const op = { 'photo-status': 'control', 'photo-pause': 'pause', 'photo-resume': 'resume' }[action];
    if (op === 'resume' && options.confirmation !== 'RESUME_PHOTO_PROCESSING')
      throw new Error('An explicit --confirmation RESUME_PHOTO_PROCESSING is required');
    const body = { op, ...(op !== 'control' && { requestId: options.id, expectedRevision: revision() }),
      ...(op === 'resume' && { confirmation: options.confirmation }) };
    try {
      return await json(`${core}/api/phone-media/processing`, { actor: options.actor, fetchImpl: deps.fetchImpl, body });
    } catch (error) {
      if (op === 'control') throw error;
      // A lost reply can follow a committed pause/resume. Keep the original
      // identity; the operator reads photo-status instead of repeating blindly.
      const refused = ['PHOTO_CONTROL_INVALID', 'PHOTO_CONTROL_CONFLICT'].includes(error.body?.code);
      throw Object.assign(error, { outcome: refused ? 'refused' : 'uncertain', requestId: options.id });
    }
  }
  if (action === 'submit') {
    if (!options.file) throw new Error('--file needs a JSON request');
    return client('', JSON.parse(fs.readFileSync(options.file, 'utf8')));
  }
  if (action === 'migrate') return client('/migrate', { sha256: options.sha256 });
  if (action === 'archive') return client('/archive', {});
  if (action === 'recover') return client(`/${options.id}/recover`, { expectedRevision: revision(), dispatchId: options['dispatch-id'],
    confirmation: options.confirmation, receiptRef: options.receipt });
  if (action === 'reserve') return client(`/${options.id}/reserve`, { expectedRevision: revision(), start: options.start, priority: options.priority === undefined ? 5 : Number(options.priority) });
  if (action === 'cancel') return client(`/${options.id}/cancel`, { expectedRevision: revision() });
  if (action === 'reconcile') return client(`/${options.id}/reconcile`, {});
  const benchmark = options.benchmark || `${core}/benchmark`;
  if (action === 'island-watch') {
    return require('./island-executor.cjs').watchIsland(options.id, client,
      islandDeps(core, { actor: options.actor, benchmark, ...deps }), { when: options.when || 'tonight' });
  }
  if (action === 'island-settle') {
    return require('./island-executor.cjs').settleIsland(await client(`/${options.id}`), client,
      islandDeps(core, { actor: options.actor, benchmark, ...deps }));
  }
  const job = await client(`/${options.id}`);
  const expectedRevision = revision();
  // Core permits an exact terminal load-test receipt to be redelivered with
  // its original revision after a lost finish response. Active writes still
  // require the current revision; the server verifies the complete receipt.
  const terminalLoadTest = action === 'finish-operator' && job.releaseReceipt?.loadTestHash
    && ['completed', 'failed', 'cancelled'].includes(job.state);
  if (job.revision !== expectedRevision && !terminalLoadTest) throw new Error('Request changed; read its current revision');
  if (['begin-operator', 'finish-operator'].includes(action)) {
    if (job.executor?.mode !== 'operator' || !['diagnostic', 'other'].includes(job.kind)) throw new Error('This request has no operator executor');
    if (action === 'begin-operator') return client(`/${job.id}/begin`, { expectedRevision: job.revision });
    if (!options.file) throw new Error('--file needs the local terminal operator receipt');
    const bytes = fs.readFileSync(options.file);
    if (bytes.length > 1024 * 1024) throw new Error('Operator receipt exceeds 1 MiB');
    const receipt = JSON.parse(bytes);
    if (receipt.contract !== 'agentx.operator-heavy-work/v1' || receipt.queueRequestId !== job.id
      || receipt.dispatchId !== job.dispatchId || receipt.receiptRef !== job.executor.receiptRef
      || receipt.actor !== options.actor || receipt.runtimeReleased !== true
      || !['completed', 'failed', 'cancelled'].includes(receipt.state)) throw new Error('Receipt differs from this operator dispatch or lacks terminal/release evidence');
    if (job.revision !== expectedRevision && receipt.loadTest === undefined) throw new Error('Request changed; read its current revision');
    return finishOperator(client, job.id, { expectedRevision, dispatchId: job.dispatchId,
      state: receipt.state, receiptRef: receipt.receiptRef,
      ...(receipt.loadTest !== undefined && { loadTest: receipt.loadTest }),
      receiptSha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
      confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED' }, deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))));
  }
  return runJob(job, client, { actor: options.actor, benchmark, core, ...deps });
}
if (require.main === module) main().then(data => {
  process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + '\n');
}).catch(error => {
  process.stdout.write(JSON.stringify({ ok: false, message: error.message, code: error.body?.code, queueId: error.queueId, requestId: error.requestId,
    outcome: error.outcome, leaseReleaseError: error.leaseReleaseError, maintenance: error.maintenance }) + '\n');
  process.exitCode = error.outcome === 'uncertain' ? 3 : error.outcome === 'refused' ? 4 : 1;
});

module.exports = { main, parse, json, runJob, checkPlan, finishOperator };
