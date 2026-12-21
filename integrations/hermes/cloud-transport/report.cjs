'use strict';

// An isolated model call on the CloudX subscription. This socket serves only
// Pipeline reports. It cannot initiate a consultation or execute profile tools.
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { mkdir, open, chmod } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');
const { hermesRoutes } = require('./routes.cjs');
const { allowed } = require('../subscription/client.cjs');
const { readReportResponse } = require('./report-response.cjs');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sendJson = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

function status(policy) {
  return { schema: 'agentx.cloudx-report/v1', fingerprint: hash(policy), billing: 'included',
    models: policy.models.map(row => row.model) };
}

function payloadFor(body, policy) {
  const model = policy.reportPolicy.models.find(row => row.model === body?.model);
  if (!model || body.fingerprint !== hash(policy.reportPolicy) || body.maxCalls !== 1 || body.maxCostNanodollars !== 0
    || ![body.callId, body.requestId, body.prepareId].every(id => typeof id === 'string' && uuid.test(id))
    || !Number.isSafeInteger(body.maxTokens) || body.maxTokens < 1 || body.maxTokens > model.maxTokens
    || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 64
    || body.messages.some(row => !['user', 'system'].includes(row?.role) || typeof row.content !== 'string'
      || !row.content.trim() || Object.keys(row).some(key => !['role', 'content'].includes(key)))
    || !body.messages.some(row => row.role === 'user')
    || Object.keys(body).some(key => !['model', 'messages', 'fingerprint', 'maxTokens', 'maxCalls', 'maxCostNanodollars',
      'requestId', 'callId', 'prepareId'].includes(key))) return null;
  const route = [policy.main, policy.backup].find(row => 'openai/' + row.id === model.model && row.provider === 'openai');
  if (!route) return null;
  const payload = { model: route.id, stream: true, store: false, reasoning: { effort: 'low' },
    instructions: body.messages.filter(row => row.role === 'system').map(row => row.content).join('\n\n'),
    input: body.messages.filter(row => row.role === 'user').map(row => ({
      role: 'user', content: [{ type: 'input_text', text: row.content }]
    })) };
  return { route, payload };
}

// A client disconnect or process restart never frees a consumed call identity.
// No documents, prompts or provider output are written to the claim directory.
async function claim(root, body) {
  await mkdir(root, { mode: 0o700, recursive: true });
  const file = await open(join(root, hash(body.callId.toLowerCase())), 'wx', 0o600);
  try { await file.writeFile(hash(body)); await file.sync(); } finally { await file.close(); }
  const dir = await open(root, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

function reportServer({ routes, claims, send = fetch }) {
  return createServer(async (req, res) => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(165000)]);
    res.once('close', () => controller.abort());
    let uncertain = false;
    const refuse = (code, reason) => sendJson(res, code, {
      state: uncertain ? 'unknown' : 'not-dispatched', code: reason
    });
    try {
      if (req.url === '/status' && req.method === 'GET') return sendJson(res, 200, status((await routes()).reportPolicy));
      if (req.url !== '/v1/report' || req.method !== 'POST') return refuse(404, 'CLOUDX_REPORT_INVALID');
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        if ((size += chunk.length) > 4_000_000) return refuse(413, 'CLOUDX_REPORT_TOO_LARGE');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      const policy = await routes();
      const request = payloadFor(body, policy);
      if (!request) return refuse(403, 'CLOUDX_REPORT_POLICY_MISMATCH');
      const { route, payload } = request;
      const { core } = policy.reportPolicy;
      if (!await allowed(core, send, signal)) return refuse(403, 'CLOUDX_BUDGET_DENIED');
      const auth = await policy.headers();
      if (!await allowed(core, send, signal)) return refuse(403, 'CLOUDX_BUDGET_DENIED');
      if (hash((await routes()).reportPolicy) !== body.fingerprint) return refuse(409, 'CLOUDX_REPORT_POLICY_MISMATCH');
      signal.throwIfAborted();
      uncertain = true;
      await claim(claims, body);
      signal.throwIfAborted();
      const upstream = await send(route.endpoint + '/responses', { method: 'POST', signal, redirect: 'error',
        headers: { ...auth, 'content-type': 'application/json', accept: 'text/event-stream',
          'openai-beta': 'responses=experimental', originator: 'hermes' }, body: JSON.stringify(payload) });
      const { answer, id, ...usage } = await readReportResponse(upstream, route.id);
      const completedAt = new Date().toISOString();
      const receipt = { source: 'hermes/cloudx', model: body.model, billing: 'included', modelCalls: 1, tools: 0,
        requestHash: hash(body), responseHash: hash(answer), runHash: hash(id), usage, completedAt };
      // This provider has no request-level token cap. Check verified usage
      // including reasoning before returning any response to the runner.
      const fits = usage.outputTokens <= body.maxTokens && usage.inputTokens + usage.outputTokens <= route.context;
      return sendJson(res, 200, { state: 'completed', receipt, ...(fits && { answer }) });
    } catch {
      if (!res.destroyed) refuse(503, uncertain ? 'CLOUDX_REPORT_UNCONFIRMED' : 'CLOUDX_REPORT_UNAVAILABLE');
    }
  });
}

async function start([configPath, subscriptionFile, socket, ...extra]) {
  if (extra.length || !isAbsolute(socket) || Buffer.byteLength(socket) > 107) throw new Error('Invalid socket');
  process.umask(0o077);
  const routes = hermesRoutes({ configPath, subscriptionFile, report: true });
  await routes();
  const server = reportServer({ routes, claims: socket + '.claims' });
  server.on('error', () => { process.exitCode = 1; });
  server.listen(socket, async () => {
    try { await chmod(socket, 0o600); } catch { server.close(); process.exitCode = 1; }
  });
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => server.close());
}

if (require.main === module) start(process.argv.slice(2)).catch(() => {
  process.stderr.write('CloudX report socket unavailable\n');
  process.exitCode = 1;
});
module.exports = { reportServer, payloadFor, status };
