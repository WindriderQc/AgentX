#!/usr/bin/env node
'use strict';

// Run this fixed suite once per admitted operator dispatch. The external
// operator owns the durable launch fence, native release and terminal receipt.
const { parseArgs } = require('node:util');
const { cases, ownerCases, candidate, assess } = require('./nestor-language-cases.cjs');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const contract = 'agentx.nestor-language-check/v1';
const usage = 'node core/scripts/nestor-language-check.cjs [--seed <label>] [--owner-pipeline] (--dry-run | --core <origin> --request-id <uuid> --dispatch-id <uuid>)';
const invalid = code => { throw Object.assign(new Error(code), { checkCode: code }); };

function parse(argv) {
  const { values } = parseArgs({ args: argv, options: {
    'dry-run': { type: 'boolean' }, 'owner-pipeline': { type: 'boolean' }, seed: { type: 'string' }, core: { type: 'string' },
    'request-id': { type: 'string' }, 'dispatch-id': { type: 'string' }
  } });
  const seed = values.seed ?? new Date().toISOString().slice(0, 10);
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(seed)) invalid('INVALID_SEED');
  const ownerPipeline = values['owner-pipeline'] === true;
  if (values['dry-run']) return { dryRun: true, seed, ownerPipeline };
  const requestId = values['request-id'], dispatchId = values['dispatch-id'];
  if (!uuid.test(requestId) || !uuid.test(dispatchId)) invalid('MISSING_DISPATCH');
  const url = new URL(values.core);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback || url.username || url.password || url.search || url.hash || url.pathname !== '/') invalid('INVALID_ORIGIN');
  return { core: url.origin, requestId, dispatchId, seed, ownerPipeline };
}

function result(row, payload, message, elapsedMs) {
  const offered = payload.tools.map(tool => tool.function.name);
  const actual = Array.isArray(message?.tool_calls)
    ? message.tool_calls.slice(0, 4).map(call => offered.includes(call?.function?.name) ? call.function.name : 'unknown') : [];
  return { id: row.id, expected: row.tool, actual, offered, elapsedMs, verdict: assess(row, payload, message) };
}

async function run({ core, requestId, dispatchId, seed, dryRun, ownerPipeline }, {
  token = process.env.AGENTX_LLM_API_KEY, fetchImpl = fetch, signal = new AbortController().signal
} = {}) {
  const rows = ownerPipeline ? ownerCases(seed) : cases(seed);
  const report = { contract, status: 'incomplete', ...(ownerPipeline && { suite: 'owner-pipeline' }), seed, requestId, dispatchId, total: rows.length,
    attempted: 0, completed: 0, passed: 0, failed: 0, unresolved: false, cases: [] };
  if (dryRun) {
    for (const row of rows) {
      const payload = await candidate(row);
      report.cases.push({ id: row.id, text: row.text, expected: row.tool, offered: payload.tools.map(t => t.function.name) });
    }
    return { ...report, status: 'preview' };
  }

  const queue = '/api/cluster/schedule/work-queue/' + requestId;
  async function request(path, body, timeout = 10000, auth = false) {
    const headers = { 'content-type': 'application/json', 'x-service-caller': 'nestor-language-check' };
    if (auth) {
      headers.authorization = 'Bearer ' + token;
      // Even a gateway client normally dedicated to conversations must not
      // move this scheduled check onto an alternate inference endpoint.
      headers['x-agentx-continuity'] = 'none';
    }
    const response = await fetchImpl(core + path, { method: body ? 'POST' : 'GET', headers, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), body: body && JSON.stringify(body) });
    if (!response.ok) invalid((auth ? 'GATEWAY_' : 'QUEUE_') + response.status);
    const data = await response.json();
    if (!auth && data?.ok !== true) invalid('QUEUE_UNVERIFIED');
    return { data: auth ? data : data.data, headers: response.headers };
  }

  try {
    if (!token || typeof token !== 'string' || /\s/.test(token)) invalid('MISSING_KEY');
    const { data: job } = await request(queue);
    if (job?.id !== requestId || job.dispatchId !== dispatchId || job.state !== 'dispatching'
      || job.executor?.mode !== 'operator') invalid('DISPATCH_MISMATCH');
    let version;
    for (const row of rows) {
      signal.throwIfAborted();
      report.current = row.id;
      const payload = await candidate(row);
      if (!payload.tools.some(tool => tool.function.name === (row.tool || row.challenge))) {
        report.cases.push(result(row, payload, null, 0));
        report.failed++;
        continue;
      }
      const { data: proof } = await request(queue + '/assert-dispatch', { dispatchId });
      if (proof?.admitted !== true || proof.id !== requestId || proof.dispatchId !== dispatchId
        || proof.runtimeAdmissionRequired !== true) invalid('DISPATCH_UNVERIFIED');
      const remaining = Date.parse(job.reservation?.end) - Date.parse(proof.checkedAt) - 5000;
      if (!(remaining >= 10000)) invalid('WINDOW_TOO_SHORT');
      signal.throwIfAborted();
      const start = Date.now();
      report.attempted++;
      report.unresolved = true;
      // No fallbacks, retries, live sessions or tool handlers in this client.
      const { data, headers } = await request('/api/llm/v1/chat/completions', payload, Math.min(remaining, 90000), true);
      if (!Array.isArray(data?.choices) || data.choices.length !== 1 || !data.choices[0]?.message) invalid('UNVERIFIED_COMPLETION');
      report.unresolved = false;
      report.completed++;
      const resolved = headers.get('x-agentx-resolved-model-version');
      if (!resolved || resolved === 'unknown' || headers.get('x-agentx-fallback-used') !== 'false'
        || headers.get('x-agentx-conversation-state')) invalid('UNVERIFIED_TARGET');
      version ??= resolved;
      if (version !== resolved) invalid('TARGET_CHANGED');
      const choice = data.choices[0];
      const observation = result(row, payload, choice.message, Date.now() - start);
      if (!['stop', 'tool_calls'].includes(choice.finish_reason)) observation.verdict = 'incomplete_answer';
      report.cases.push(observation);
      if (observation.verdict === 'pass') report.passed++;
      else report.failed++;
    }
    delete report.current;
    report.status = report.failed ? 'fail' : 'pass';
  } catch (error) {
    // A transport error can include the gateway URL and request. Keep only
    // local codes. A dropped response must be reconciled before settlement.
    report.error = error.checkCode || (signal.aborted ? 'INTERRUPTED' : 'CHECK_INTERRUPTED');
  }
  return report;
}

const exitCode = status => ({ pass: 0, preview: 0, fail: 1 })[status] ?? 2;
if (require.main === module) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  Promise.resolve().then(() => run(parse(process.argv.slice(2)), { signal: controller.signal }))
    .then(report => {
      process.stdout.write(JSON.stringify(report) + '\n');
      process.exitCode = exitCode(report.status);
    }).catch(error => {
      process.stderr.write(usage + '\n');
      process.stdout.write(JSON.stringify({ contract, status: 'incomplete', error: error.checkCode || 'INVALID_INVOCATION' }) + '\n');
      process.exitCode = 2;
    });
}

module.exports = { parse, run, exitCode };
