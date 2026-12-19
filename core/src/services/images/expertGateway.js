'use strict';
// Credentials stay in Core. The browser only reaches the Atelier surface API.
const http = require('node:http');
const path = require('node:path');
function configured(env = process.env) {
  if (env.AGENTX_IMAGEX_SOCKET) return path.isAbsolute(env.AGENTX_IMAGEX_SOCKET);
  return !!(env.OPENCLAW_GATEWAY_URL && env.OPENCLAW_GATEWAY_TOKEN);
}

function socketRequest(socketPath, input, signal) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, method: 'POST', path: '/api/agentx/imagex/studio',
      agent: false, signal, headers: { 'Content-Type': 'application/json' } }, body => {
      if (body.statusCode !== 200) body.resume();
      resolve({ ok: body.statusCode === 200, body });
    });
    request.on('error', reject);
    request.end(JSON.stringify(input));
  });
}
async function invoke(input, { onEvent = () => {}, signal, timeoutMs = 180000, env = process.env, fetchImpl = fetch } = {}) {
  if (!configured(env)) throw Object.assign(new Error('The link to Hermes is not configured.'), { statusCode: 503 });
  const base = env.AGENTX_IMAGEX_SOCKET ? null : new URL(env.OPENCLAW_GATEWAY_URL);
  if (base && (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)) throw new Error('Invalid expert gateway origin');
  const controller = new AbortController(), abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = !base ? await socketRequest(env.AGENTX_IMAGEX_SOCKET, input, controller.signal)
      : await fetchImpl(new URL('/api/agentx/imagex/studio', base), {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${env.OPENCLAW_GATEWAY_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input)
    });
    if (!response.ok) throw new Error('The Hermes relay is unavailable.');
    const decoder = new TextDecoder(); let pending = '', bytes = 0, result;
    const consume = async line => {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === 'error') throw new Error(event.message || 'The Hermes consultation failed.');
      if (event.type === 'result') {
        if (result) throw new Error('Duplicate expert result');
        result = event.result;
      } else if (['started', 'tool_use', 'tool_result'].includes(event.type)) await onEvent(event);
    };
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 262144) throw new Error('The Hermes answer exceeds the limit.');
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n'); pending = lines.pop();
      for (const line of lines) await consume(line);
    }
    pending += decoder.decode(); if (pending) await consume(pending);
    if (result?.ok !== true || result.expert !== 'hermes') throw new Error('Hermes did not provide a confirmed result.');
    return result;
  } finally { controller.abort(); clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
const REFERENCE_INSPECTION_VERSION = 2;
async function supportsReferenceInspection() {
  const result = await invoke({ action: 'describe' }, { timeoutMs: 12000 });
  return result.capabilities?.referenceInspectionEvidence === REFERENCE_INSPECTION_VERSION;
}
module.exports = { configured, invoke, supportsReferenceInspection, REFERENCE_INSPECTION_VERSION };
