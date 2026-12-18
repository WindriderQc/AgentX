'use strict';

// A native run calls back into its original Core turn. No detached inference,
// model choice or tool dispatch is available through the provider endpoint.
const { randomUUID, timingSafeEqual } = require('node:crypto');
const { PRINCIPAL_MODEL_ALIAS } = require('../routing/principalAlias');

function authenticated(req, token) {
  const expected = Buffer.from('Bearer ' + token);
  const actual = Buffer.from(req.headers?.authorization || '');
  return Boolean(token) && actual.length === expected.length && timingSafeEqual(expected, actual);
}

function completion(res, body) {
  const common = { model: PRINCIPAL_MODEL_ALIAS, id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000) };
  let sent = '';
  function chunk(delta, finish_reason = null, usage) {
    if (!res.headersSent) res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const choices = usage ? [] : [{ index: 0, delta, finish_reason }];
    res.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk', choices, usage }) + '\n\n');
  }
  function push(text) {
    if (!text || body.stream !== true) return;
    if (!sent) chunk({ role: 'assistant' });
    sent += text;
    chunk({ content: text });
  }
  function finish(result) {
    const text = result.text;
    const counts = result.metadata?.usage;
    const usage = counts && { prompt_tokens: counts.promptTokens, completion_tokens: counts.completionTokens, total_tokens: counts.totalTokens };
    if (!text?.trim() || !text.startsWith(sent)) throw new Error('Unverified provider output');
    if (body.stream !== true) return res.json({ ...common, object: 'chat.completion', usage,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
    push(text.slice(sent.length));
    chunk({}, 'stop');
    if (usage && body.stream_options?.include_usage) chunk(null, null, usage);
    res.end('data: [DONE]\n\n');
  }
  return { push, finish };
}

function createHermesTurnProvider({ token, persona }) {
  const active = new Map();
  function bind(text, execute) {
    const id = randomUUID();
    const stop = new AbortController();
    const slot = { text, stop, execute, instructions: 'AgentX-Turn ' + id, close() {
      active.delete(id);
      stop.abort();
    } };
    active.set(id, slot);
    return slot;
  }
  async function handle(req, res) {
    const reject = code => res.status(code).json({ error: { message: 'This native turn is unavailable.' } });
    if (!authenticated(req, token)) return reject(401);
    const body = req.body;
    if (body?.model !== PRINCIPAL_MODEL_ALIAS || !Array.isArray(body.messages) || body.messages.length !== 2
        || body.tools?.length || body.functions?.length) return reject(400);
    const [system, input] = body.messages;
    if (system?.role !== 'system' || typeof system.content !== 'string' || input?.role !== 'user') return reject(400);
    const id = /(?:^|\n)AgentX-Turn ([0-9a-f-]{36})\s*$/.exec(system.content)?.[1];
    const slot = active.get(id);
    if (!slot || input.content !== slot.text) return reject(409);
    const role = persona(system.content);
    if (!role) return reject(422);
    // Consume the grant synchronously. An SDK retry cannot start the tool loop twice.
    active.delete(id);
    res.once('close', () => { if (!res.writableEnded) slot.stop.abort(); });
    try {
      const stream = completion(res, body);
      slot.result = await slot.execute(role, stream.push, slot.stop.signal);
      stream.finish(slot.result);
    } catch (error) {
      slot.failure = error;
      if (res.headersSent) res.destroy();
      else reject(502);
    }
  }
  return { bind, handle };
}
module.exports = { createHermesTurnProvider, authenticated };
