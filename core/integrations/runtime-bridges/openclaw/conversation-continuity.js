'use strict';

// Transport only. Core owns selection, refusal evidence, reduced context and
// the admission/settlement of every attempted inference.
const { applyRoutingHeaders, pipeRuntimeStream, publicError } = require('../common');
const { settledStream } = require('../settled-stream');
const { conversationRequested, continuityHeaders, uncertainInference, unverifiedStream } = require('../conversation');

async function serveContinuity(req, res, { body = req.body || {}, mode, runtimeServices, signal, resolveConversationTarget, noThinkModels, onStreamFailure }) {
  if (!conversationRequested(req, { ...body, mode }) || typeof runtimeServices.inference.conversation !== 'function') return false;
  const declared = String(req.get('x-agentx-think') || '').trim().toLowerCase();
  if (declared && !['on', 'off'].includes(declared)) throw Object.assign(new Error('x-agentx-think must be on or off'),
    { code: 'OPENCLAW_THINK_HEADER_INVALID', statusCode: 400 });
  const options = { ...body.options };
  delete options.num_ctx;
  delete options.attribution;
  const model = String(body.model || '').trim();
  let result;
  try { result = await runtimeServices.inference.conversation({ mode, model, stream: body.stream === true,
    options, keepAlive: body.keep_alive, format: body.format, tools: body.tools,
    think: declared ? declared === 'on' : noThinkModels?.has(model) ? false : body.think,
    callerDetail: 'openclaw-runtime-bridge',
    timeoutMs: Number(process.env.OPENCLAW_AGENTX_TIMEOUT_MS || 0) || undefined,
    ...(mode === 'chat' ? { messages: body.messages } : { prompt: body.prompt, system: body.system })
  }, { signal, consumerContract: 'openclaw-runtime-v1',
    primaryTarget: await resolveConversationTarget?.(model) }); }
  catch (error) {
    if (!signal?.aborted && uncertainInference(error)) {
      const safe = publicError(error);
      res.status(409).json({ error: safe.message, code: safe.code, executionState: 'unknown' });
      return true; // native transport rotation must not replay an uncertain call
    }
    throw error;
  }
  if (result === null) return false;
  if (typeof result?.ok !== 'boolean') {
    res.status(409).json({ error: 'Conversation completion is unverified.',
      code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', executionState: 'unknown' });
    return true;
  }
  applyRoutingHeaders(res, result.metadata);
  continuityHeaders(res, result.metadata);
  if (!result.ok) {
    res.status(result.status >= 500 ? 409 : result.status).json(result.body); return true;
  }
  if (unverifiedStream(result, body.stream)) {
    result.stream?.resume();
    res.status(409).json({ error: 'Missing native stream settlement.',
      code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', executionState: 'unknown' });
    return true;
  }
  if (result.stream) {
    res.status(result.status).type('application/x-ndjson');
    const delivery = settledStream(result.stream, result.completion, { requireTerminal: true });
    delivery.once('error', error => {
      if (signal?.aborted || res.destroyed) return;
      // A server-initiated reset is not a caller cancellation. Keep the
      // upstream failure visible while Core finishes quarantining this turn.
      onStreamFailure?.();
      if (res.headersSent) return res.destroy(error);
      res.status(409).type('application/json').json({
        error: 'Inference stream completion is unverified.',
        code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', executionState: 'unknown'
      });
    });
    if (result.conversationNotice) {
      const text = `${result.conversationNotice}\n\n`;
      // Do not commit HTTP 200 solely for a notice. A failure before the
      // first complete frame must still be able to return a non-retryable 409.
      delivery.once('data', () => {
        if (signal?.aborted || res.destroyed) return;
        res.write(JSON.stringify({ model: result.metadata.model, created_at: new Date().toISOString(), done: false,
          ...(mode === 'generate' ? { response: text } : { message: { role: 'assistant', content: text } }) }) + '\n');
      });
    }
    pipeRuntimeStream(delivery, res, signal);
  } else if (body.stream === true) {
    // A status-only response needs no model and preserves Ollama's terminal shape.
    res.status(result.status).type('application/x-ndjson').end(JSON.stringify(result.body) + '\n');
  } else res.status(result.status).json(result.body);
  return true;
}

module.exports = { serveContinuity };
