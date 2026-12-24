'use strict';

const { createServer } = require('node:http');
const { pipeline } = require('node:stream/promises');
const { timingSafeEqual } = require('node:crypto');
const { allowed: gate } = require('../subscription/client.cjs');
const { hermesRoutes, nativeRoutes, discoverFree } = require('./routes.cjs');

function refuse(res, status) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Cloud request unavailable', type: 'provider_error' } }));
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
  // Recheck after OAuth refresh. A denied tool continuation must not leave the host.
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

async function start(argv, env = process.env) {
  const hermes = argv[0] === '--hermes';
  const [runtimeRoot, configPath, agentId] = argv;
  const [core, port, ...extra] = argv.slice(hermes ? 2 : 3);
  const describe = core === '--describe';
  const free = !hermes && core === '--pick-free';
  if (!core || extra.length || ((describe || free) ? port !== undefined
    : !/^[1-9]\d{0,4}$/.test(port || '') || Number(port) > 65535)) throw new Error('Invalid transport arguments');
  const settings = { configPath, pinFile: env.RELAY_FREE_PIN, subscriptionFile: env.RELAY_SUBSCRIPTION_PIN };
  const routes = hermes ? hermesRoutes({ ...settings, core: describe ? undefined : core })
    : nativeRoutes({ ...settings, runtimeRoot, agentId });
  if (free) return console.log(JSON.stringify(await discoverFree(configPath)));
  if (describe || hermes) {
    const { main, backup } = await routes();
    if (describe) return console.log(JSON.stringify({ main, backup }));
  }
  return server({ token: env.RELAY_KEY, core, routes, report: row => console.log(JSON.stringify(row)) })
    .listen(Number(port), '127.0.0.1');
}

if (require.main === module) start(process.argv.slice(2)).catch(() => {
  console.error('Cloud transport configuration unavailable');
  process.exitCode = 1;
});

module.exports = { server };
