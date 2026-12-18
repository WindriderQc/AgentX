'use strict';

const { createServer } = require('node:http');
const { pipeline } = require('node:stream/promises');
const { timingSafeEqual } = require('node:crypto');
const { nativeRoutes, discoverFree } = require('./routes.cjs');

function refuse(res, status) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Cloud request unavailable', type: 'provider_error' } }));
}

async function gate(core, send, signal) {
  const result = await send(new URL('/api/budget/escalation-recommendation', core), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: 'error', cache: 'no-store'
  });
  if (!result.ok) return false;
  const body = await result.json();
  // Core returns its recommendation directly. Do not infer a grant from
  // a wrapper, malformed success flag or another budget's health.
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'data' in body
    || ['success', 'ok'].some(key => key in body && body[key] !== true)) return false;
  const rule = body.escalation;
  return rule?.gate_basis === 'cloud_spend' && rule.cloud_allowed === true
    && (rule.recommendation === 'allow' || rule.recommendation === 'limited');
}

async function forward(req, res, { token, core, routes, send = fetch, report = () => {} }) {
  const auth = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + token);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return refuse(res, 401);
  const responses = req.url === '/responses';
  if (req.method !== 'POST' || (!responses && req.url !== '/chat/completions')) return refuse(res, 404);
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(165000)]);
  res.once('close', () => abort.abort());
  if (res.destroyed) return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 2 ** 22) return refuse(res, 413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks)); } catch { return refuse(res, 400); }
  const policy = await routes();
  signal.throwIfAborted();
  const route = [policy.main, policy.backup].find(item => item && item.id === body?.model
    && item.provider === (responses ? 'openai' : 'openrouter'));
  if (!route || body.store === true || body.background === true
    || (body.tools && (!Array.isArray(body.tools) || body.tools.some(tool => tool?.type !== 'function')))) {
    return refuse(res, 403);
  }
  if (!await gate(core, send, signal)) return refuse(res, 403);
  signal.throwIfAborted();
  const headers = await policy.headers(route);
  signal.throwIfAborted();
  // Recheck after an SDK refresh. A denied tool continuation must not leave the host.
  if (!await gate(core, send, signal)) return refuse(res, 403);
  if (responses) {
    // Hermes may carry its entire prompt in a developer message.
    body.instructions ??= '';
    delete body.service_tier;
    body.store = false;
    headers.originator = 'hermes';
    headers['openai-beta'] = 'responses=experimental';
  } else {
    // A free OpenRouter model can otherwise be replaced by a caller's paid list.
    if (['models', 'plugins', 'transforms', 'route'].some(k => k in body)) return refuse(res, 403);
    delete body.session_id;
    body.provider = { allow_fallbacks: false };
  }
  signal.throwIfAborted();
  const response = await send(route.endpoint + req.url, { method: 'POST', signal, redirect: 'error',
    headers: { ...headers, 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify(body) });
  report({ provider: route.provider, model: route.id, status: response.status });
  if (!response.ok) {
    await response.body?.cancel();
    return refuse(res, response.status);
  }
  res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'application/json' });
  await pipeline(response.body, res);
}

function server(options) {
  if (typeof options.token !== 'string' || !/^[!-~]{32,}$/.test(options.token)) throw new Error('Transport secret required');
  return createServer((req, res) => forward(req, res, options).catch(() => refuse(res, 503)));
}

if (require.main === module) {
  const [runtimeRoot, configPath, agentId, core, port] = process.argv.slice(2);
  const routes = nativeRoutes({ runtimeRoot, configPath, agentId, pinFile: process.env.RELAY_FREE_PIN,
    subscriptionFile: process.env.RELAY_SUBSCRIPTION_PIN });
  if (core === '--pick-free') {
    discoverFree(configPath).then(id => console.log(JSON.stringify(id)));
  } else if (core === '--describe') {
    routes().then(({ main, backup }) => console.log(JSON.stringify({ main, backup })));
  } else {
    server({ token: process.env.RELAY_KEY, core, routes, report: row => console.log(JSON.stringify(row)) })
      .listen(Number(port), '127.0.0.1');
  }
}

module.exports = { server };
