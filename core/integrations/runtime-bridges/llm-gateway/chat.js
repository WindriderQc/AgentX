'use strict';

// One OpenAI-compatible chat path for every gateway client. Inference, admission,
// the principal alias and coding settlement stay Core's; a client only changes
// the attested caller and consumer contract. Protocol front-ends (chat
// completions, responses) render the same result in their own shape.
const { randomUUID } = require('crypto');
const { Readable, Transform } = require('stream');
const { StringDecoder } = require('string_decoder');
const { conversationRequested, continuityHeaders, uncertainInference, unverifiedStream } = require('../conversation');
const { setTimeout: delay } = require('node:timers/promises');
const {
  applyRoutingHeaders,
  pipeRuntimeStream,
  publicError,
  requestAbort,
  sendRuntimeError
} = require('../common');
const { imageMediaType, ollamaMessages } = require('./messages');
const { settledStream } = require('../settled-stream');
const { isPreRoutingValidationRefusal } = require('../../../src/extensions/trustedRuntimeServices');
const { approvedModels, modelCatalog, resolveGatewayTarget } = require('./model-catalog');
const { PRINCIPAL_MODEL_ALIAS } = require('../principal-model');
const { busyMessage, claimOf } = require('../openclaw/busy-reply');
const { qualifiedToolExecution } = require('../../../src/services/qualifiedToolExecution');
const { currentMemoryInput } = require('../../../src/services/ownerMemoryTurn');

const HARNESS_VERSION = '1.2.0';

function requireApprovedModel(snapshot, model) {
  const requested = String(model || '').trim();
  if (!requested) {
    const error = new Error('model is required');
    error.statusCode = 400;
    error.code = 'MODEL_REQUIRED';
    throw error;
  }
  if (!approvedModels(snapshot).includes(requested)) {
    const error = new Error('model is not approved by the effective AgentX runtime policy');
    error.statusCode = 409;
    error.code = 'MODEL_NOT_EFFECTIVE';
    throw error;
  }
  return requested;
}

function openAiUsage(body) {
  return {
    prompt_tokens: Number(body?.prompt_eval_count || 0),
    completion_tokens: Number(body?.eval_count || 0),
    total_tokens: Number(body?.prompt_eval_count || 0) + Number(body?.eval_count || 0)
  };
}

function openAiToolCalls(calls) {
  return (calls || []).map((call, index) => ({
    id: call?.id || `call_agentx_${index}_${randomUUID()}`,
    type: 'function',
    function: {
      name: String(call?.function?.name || ''),
      arguments: typeof call?.function?.arguments === 'string'
        ? call.function.arguments
        : JSON.stringify(call?.function?.arguments || {})
    }
  }));
}

function openAiCompletion(body, requestedModel) {
  const message = body?.message || {};
  const result = {
    id: `chatcmpl-agentx-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body?.model || requestedModel,
    choices: [{
      index: 0,
      message: {
        role: message.role || 'assistant',
        content: message.content ?? body?.response ?? '',
        ...(Array.isArray(message.tool_calls) && { tool_calls: openAiToolCalls(message.tool_calls) })
      },
      finish_reason: body?.done_reason || (Array.isArray(message.tool_calls) ? 'tool_calls' : 'stop')
    }],
    usage: openAiUsage(body)
  };
  if (message.thinking) result.choices[0].message.reasoning_content = message.thinking;
  return result;
}

class OllamaToOpenAiSse extends Transform {
  constructor(requestedModel, requireTerminal = false) {
    super();
    this.requireTerminal = requireTerminal;
    this.requestedModel = requestedModel;
    this.id = `chatcmpl-agentx-${randomUUID()}`;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.sentRole = false;
    this.sentDone = false;
  }

  _emitChunk(body) {
    const message = body?.message || {};
    const delta = {};
    if (!this.sentRole) {
      delta.role = message.role || 'assistant';
      this.sentRole = true;
    }
    if (message.content) delta.content = message.content;
    if (message.thinking) delta.reasoning_content = message.thinking;
    if (Array.isArray(message.tool_calls)) delta.tool_calls = openAiToolCalls(message.tool_calls);
    const finishReason = body?.done
      ? (body.done_reason || (Array.isArray(message.tool_calls) ? 'tool_calls' : 'stop'))
      : null;
    const chunk = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: body?.model || this.requestedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    };
    if (body?.done) chunk.usage = openAiUsage(body);
    this.push(`data: ${JSON.stringify(chunk)}\n\n`);
    if (body?.done && !this.sentDone) {
      this.sentDone = true;
      this.push('data: [DONE]\n\n');
    }
  }

  _drain(final) {
    let boundary;
    while ((boundary = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, boundary).trim();
      this.buffer = this.buffer.slice(boundary + 1);
      if (!line) continue;
      try { this._emitChunk(JSON.parse(line)); } catch { /* malformed upstream chunk is ignored */ }
    }
    if (final && this.buffer.trim()) {
      try { this._emitChunk(JSON.parse(this.buffer.trim())); } catch { /* ignored */ }
      this.buffer = '';
    }
  }

  _transform(chunk, _encoding, callback) {
    this.buffer += this.decoder.write(chunk);
    this._drain(false);
    callback();
  }

  _flush(callback) {
    this.buffer += this.decoder.end();
    this._drain(true);
    if (!this.sentDone && this.requireTerminal) return callback(new Error('Missing terminal conversation frame'));
    if (!this.sentDone) this.push('data: [DONE]\n\n');
    callback();
  }
}

// A coding worker loses its whole conversation when one request is refused, so
// the patient route waits for the host instead: behind another workload, and
// behind a benchmark that reserved the host. Both are refused before anything
// is dispatched, which makes trying again safe.
const PATIENT_WAIT_MS = 8 * 60 * 1000;
const PATIENT_RETRY_MS = 3000;
const HOST_BUSY_CODES = new Set(['RUNTIME_INFERENCE_ADMISSION_DENIED', 'BENCHMARK_CLAIM_ACTIVE']);

async function whenAdmitted(run, { waitMs = 0, retryMs = PATIENT_RETRY_MS, signal } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!HOST_BUSY_CODES.has(error?.code) || signal?.aborted || Date.now() + retryMs > deadline) throw error;
      // A claim announced to end after the wait would only delay the same refusal.
      const until = Date.parse(claimOf(error)?.until || '');
      if (Number.isFinite(until) && until > deadline) throw error;
      await delay(retryMs, undefined, { signal });
    }
  }
}

// A model that does not read images receives a description instead. Core's
// pinned vision path describes each message's images (four at a time,
// its analysis limit) and the text replaces them. The refusal that triggers
// this happens before routing, so nothing has been dispatched yet.
const VISION_REQUIRED = 'INFERENCE_VISION_REQUIRED';
const DESCRIBE_BATCH = 4;
const DESCRIBE_CONTEXT_CHARS = 2000;

function describePrompt(context) {
  return 'Describe these images precisely and completely for an assistant that cannot see them: '
    + 'visible text verbatim, layout, objects, people, colors, charts and any error messages. '
    + (context ? `The user's message that accompanies them:\n${context.slice(0, DESCRIBE_CONTEXT_CHARS)}` : '');
}

async function describedMessages(messages, { runtimeServices, model, signal, admitted }) {
  const { analyzeImages } = require('../../../src/services/imageAnalysisService');
  const described = [];
  for (const message of messages) {
    if (!message.images?.length) { described.push(message); continue; }
    const notes = [];
    for (let start = 0; start < message.images.length; start += DESCRIBE_BATCH) {
      const batch = message.images.slice(start, start + DESCRIBE_BATCH);
      const { text } = await admitted(() => analyzeImages({
        messages: [{ role: 'user', content: [{ type: 'text', text: describePrompt(message.content) },
          ...batch.map(data => ({ type: 'image_url', image_url: { url: `data:${imageMediaType(data) || 'image/png'};base64,${data}` } }))] }],
        signal, runtimeServices, callerDetail: 'llm-gateway-image-description', consumerContract: 'llm-gateway-vision-v2'
      }));
      const range = batch.length === 1 ? `Image ${start + 1}` : `Images ${start + 1}-${start + batch.length}`;
      notes.push(`[${range}, described by AgentX because ${model} does not read images]\n${text}`);
    }
    const { images: _images, ...rest } = message;
    described.push({ ...rest, content: [message.content, ...notes].filter(Boolean).join('\n\n') });
  }
  return described;
}

const CHAT_RENDER = Object.freeze({ json: body => body, stream: stream => stream });

// `body` is an OpenAI chat-completions request. `render` turns the chat-shaped
// answer into the front-end's protocol: `json(completion)` for one answer and
// `stream(chatSse)` for a stream of `data:` chunks ending with `[DONE]`.
async function handleChat(req, res, { runtimeServices, logger, client, body: payload, render = CHAT_RENDER, waitMs = 0 }) {
  const abort = requestAbort(req, res);
  let streaming = false;
  let coding;
  let inferenceOptions;
  let interactive = false;
  let settling = false;
  const settleCoding = async state => {
    settling = true;
    try { await coding.finish(state); }
    catch (cause) {
      throw Object.assign(new Error('Coding inference receipt persistence is unverified.', { cause }), {
        code: 'CODING_INFERENCE_SETTLEMENT_UNVERIFIED', statusCode: 503
      });
    }
  };
  try {
    const body = currentMemoryInput(payload);
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return res.status(400).json({
        error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' }
      });
    }
    const snapshot = await runtimeServices.routing.getEffectiveSnapshot({
      includeCatalog: false, includeArtifactIdentity: true,
      principalOnly: body.model === PRINCIPAL_MODEL_ALIAS || String(body.model).startsWith(PRINCIPAL_MODEL_ALIAS + '@'),
      signal: abort.signal
    });
    let messages = ollamaMessages(body.messages);
    // Native clients share this transport with workers. Only an interactive
    // request for the moving alias accepts a limited conversational reply.
    const eligible = body === payload && typeof runtimeServices.inference.conversation === 'function'
      && conversationRequested(req, { ...body, mode: 'chat', messages }, {
        dedicated: client.continuity === 'conversation', aliasOnly: true
      });
    let gatewayTarget, principalRefusal;
    try { gatewayTarget = resolveGatewayTarget(snapshot, body.model); }
    catch (error) {
      if (!eligible || error.code !== 'PRINCIPAL_MODEL_UNAVAILABLE') throw error;
      principalRefusal = error;
    }
    const toolExecution = qualifiedToolExecution(body, gatewayTarget);
    if (toolExecution) res.set('X-AgentX-Tool-Execution-Profile', 'greedy-off');
    // A report escalation call is authorized by its report execution's own
    // recorded models (#835), checked in prepare(); not by the routing table.
    const escalating = req.headers['x-agentx-report-escalation'] !== undefined && req.headers['x-agentx-report-request'] !== undefined;
    const model = escalating || principalRefusal ? String(body.model || '') : requireApprovedModel(snapshot, gatewayTarget?.model || body.model);
    coding = await require('../../../src/services/pipelineCodingInferenceService').prepare(req.headers, model, abort.signal);
    if (coding?.options?.reportEscalation) {
      const escalation = coding.options.reportEscalation;
      let answered;
      try {
        answered = await require('../../../src/services/pipelineReportEscalation').execute({ identity: escalation,
          messages: ollamaMessages(body.messages), maxTokens: Number(body.max_tokens) || 8192, requestId: escalation.callId,
          remainingNanodollars: escalation.remainingNanodollars, signal: coding.options.signal,
          timeoutMs: Math.max(1, coding.options.reportDeadlineAt - Date.now()) });
      } catch (error) {
        const state = error.executionState;
        await settleCoding(state === 'not-dispatched' ? 'refused' : state === 'completed' ? 'completed' : 'unknown');
        return res.status(error.statusCode || 502).json({ error: { message: error.message, type: 'upstream_error', code: error.code,
          executionState: state || 'unknown', attempts: error.attempts || [], ...(error.model && { model: error.model }) } });
      }
      await settleCoding('completed');
      res.set('X-AgentX-Resolved-Model-Version', answered.model);
      return res.status(200).json(render.json(openAiCompletion(answered.body, answered.model), answered.model));
    }
    inferenceOptions = {
      signal: abort.signal,
      consumerContract: client.consumerContract,
      observePromptPrefix: true,
      ...(gatewayTarget && { hostUrl: gatewayTarget.hostUrl }),
      ...(gatewayTarget?.exclusiveHost && { exclusiveHost: true }),
      ...(gatewayTarget?.topology && { topology: gatewayTarget.topology }),
      ...(coding?.options || {})
    };
    const input = () => ({
      mode: 'chat',
      model,
      ...(gatewayTarget && { options: { num_ctx: gatewayTarget.numCtx, ...(toolExecution?.options || {}) } }),
      messages,
      stream: body.stream === true,
      tools: body.tools,
      tool_choice: body.tool_choice,
      temperature: toolExecution?.temperature ?? body.temperature,
      top_p: toolExecution?.top_p ?? body.top_p,
      max_tokens: body.max_tokens,
      max_completion_tokens: body.max_completion_tokens,
      response_format: body.response_format,
      reasoning_effort: body.reasoning_effort,
      think: toolExecution?.think ?? (body.reasoning_effort === 'none' ? false : body.reasoning_effort),
      stop: body.stop,
      seed: body.seed,
      presence_penalty: body.presence_penalty,
      frequency_penalty: body.frequency_penalty,
      n: body.n,
      user: body.user,
      callerDetail: client.callerDetail,
      timeoutMs: Number(process.env.HERMES_OPENAI_TIMEOUT_MS || 0) || undefined
    });
    const execute = () => runtimeServices.inference.execute(input(), inferenceOptions);
    let result;
    if (eligible && !coding) {
      interactive = true;
      // No patient retry or image-description retry around a dispatched turn.
      // null is Core's explicit signal that no continuity policy applied.
      result = await runtimeServices.inference.conversation({ ...input(), model: PRINCIPAL_MODEL_ALIAS }, {
        signal: abort.signal, consumerContract: client.consumerContract, observePromptPrefix: true, routingSnapshot: snapshot
      });
      if (result === null) interactive = false;
      else if (!result || typeof result.ok !== 'boolean') throw Object.assign(new Error('Unverified conversation outcome'),
        { code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
    }
    if (!interactive && principalRefusal) throw principalRefusal;
    if (!interactive) {
      // Wait only around the refused call. A busy later batch or text model
      // must never cause a completed analysis to run again.
      const deadline = Date.now() + waitMs;
      const signal = inferenceOptions.signal;
      const admitted = run => whenAdmitted(run, { waitMs: Math.max(0, deadline - Date.now()), signal });
      try { result = await admitted(execute); }
      catch (error) {
        if (error?.code !== VISION_REQUIRED || !messages.some(message => message.images?.length)) throw error;
        messages = await describedMessages(messages, { runtimeServices, model, signal, admitted });
        res.set('X-AgentX-Images-Described', 'true');
        result = await admitted(execute);
      }
    }
    let codingCompletion;
    if (coding) {
      if (result.completion) {
        codingCompletion = result.completion.then(async value => { await settleCoding('completed'); return value; },
          async error => { await settleCoding('unknown'); throw error; });
        if (!result.stream) await codingCompletion;
      } else await settleCoding(result.ok ? 'completed' : 'refused');
    }
    applyRoutingHeaders(res, result.metadata);
    continuityHeaders(res, result.metadata);
    const policy = result.metadata?.thinkingPolicy;
    if (policy?.source) res.set('X-AgentX-Thinking-Source', policy.source);
    if (policy?.think !== undefined) res.set('X-AgentX-Think', String(policy.think));
    const resolvedModel = String(result.metadata?.model || '').trim();
    res.set('X-AgentX-Fallback-Used', result.metadata?.conversationContinuity
      ? String(result.metadata.conversationContinuity.state === 'backup') : resolvedModel ? String(resolvedModel !== model) : 'unknown');
    res.set('X-AgentX-Resolved-Provider', String(result.metadata?.provider || 'unknown'));
    res.set('X-AgentX-Resolved-Model-Version', String(result.metadata?.modelVersion || resolvedModel || 'unknown'));
    res.set('X-AgentX-Harness-Version', HARNESS_VERSION);
    if (!result.ok) {
      const upstream = result.body?.error;
      const message = typeof upstream === 'string' ? upstream : upstream?.message;
      return res.status(interactive && result.status >= 500 ? 409 : result.status).json({
        error: { message: message || 'AgentX inference failed', type: 'upstream_error' }
      });
    }
    // An automatic notice has no upstream stream. Render it through the
    // same native SSE serializer, including the terminal and zero usage.
    if (interactive && unverifiedStream(result, body.stream)) {
      result.stream?.resume();
      throw Object.assign(new Error('Missing native stream settlement'), { code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
    }
    if (interactive && body.stream === true && result.metadata?.conversationContinuity?.state === 'status_only') {
      result = { ...result, stream: Readable.from([Buffer.from(JSON.stringify(result.body) + '\n')]) };
    }
    if (result.stream) {
      streaming = true;
      res.status(result.status);
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      });
      const completion = codingCompletion || result.completion;
      const admitted = completion ? settledStream(result.stream, completion, { requireTerminal: interactive }) : result.stream;
      const chatSse = result.metadata.upstreamProtocol === 'openai' ? admitted : new OllamaToOpenAiSse(model, interactive);
      if (chatSse !== admitted) {
        // Keep HTTP status mutable until Core has a complete frame to deliver.
        if (interactive && result.conversationNotice) admitted.once('data', () => {
          if (abort.signal.aborted || chatSse.destroyed) return;
          chatSse.write(JSON.stringify({
            model: resolvedModel, message: { role: 'assistant', content: result.conversationNotice + '\n\n' }, done: false
          }) + '\n');
        });
        admitted.once('error', error => chatSse.destroy(error));
        admitted.pipe(chatSse);
      }
      const stream = render.stream(chatSse, (interactive && resolvedModel) || model, interactive);
      if (stream !== chatSse) {
        chatSse.once('error', error => stream.destroy(error));
        chatSse.pipe(stream);
      }
      stream.once('error', (error) => {
        if (!abort.signal.aborted) logger?.warn?.('Gateway inference stream failed', { client: client.id, code: error.code || 'STREAM_ERROR' });
        // A server reset is not a client cancellation. Core still owns the
        // native completion and the admission for this exact stream.
        if (interactive) abort.cleanup();
        if (interactive && !abort.signal.aborted && !res.headersSent && !res.destroyed) {
          res.set('Content-Type', 'application/json');
          return res.status(409).json({ error: { message: 'Conversation completion is unverified.',
            type: 'upstream_error', code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', executionState: 'unknown' } });
        }
        if (!res.destroyed) res.destroy(error);
      });
      pipeRuntimeStream(stream, res, abort.signal);
      return undefined;
    }
    const chat = result.metadata.upstreamProtocol === 'openai' ? result.body : openAiCompletion(result.body, model);
    return res.status(result.status).json(render.json(chat, (interactive && resolvedModel) || model));
  } catch (error) {
    if (interactive && !res.headersSent && !abort.signal.aborted && uncertainInference(error)) {
      return res.status(409).json({ error: { message: 'Conversation completion is unverified.',
        type: 'upstream_error', code: error.code || 'RUNTIME_INFERENCE_COMPLETION_FAILED', executionState: 'unknown' } });
    }
    if (coding && !settling) {
      const interrupted = abort.signal.aborted || coding.options.signal?.aborted
        || ['INFERENCE_TIMEOUT', 'INFERENCE_CANCELLED'].includes(error.code);
      const refused = !interrupted && (isPreRoutingValidationRefusal(error, inferenceOptions) || error.failure?.safeToRetry === true);
      try { await settleCoding(refused ? 'refused' : 'unknown'); }
      catch (persistenceError) { error = persistenceError; }
    }
    // Keep a final host refusal non-retryable even for patient clients.
    if (!res.headersSent && (HOST_BUSY_CODES.has(error?.code) || error?.code === 'RUNTIME_INFERENCE_RECOVERY_REQUIRED')) {
      res.set('x-agentx-inference-outcome', 'host-busy');
      return res.status(409).json({ error: { message: busyMessage(error), type: 'host_busy', code: error.code } });
    }
    const safe = publicError(error);
    const safeStatus = safe.status;
    if (!res.headersSent && safeStatus < 500) {
      return res.status(safeStatus).json({
        error: { message: safe.message, type: 'invalid_request_error', code: error.code || undefined,
          // Clients such as OpenCode can compact the history and retry this refusal.
          ...(error.code === 'INFERENCE_MESSAGES_TOO_LARGE' && { innererror: { code: 'context_length_exceeded' } }),
          ...(safe.data && { data: safe.data }) }
      });
    }
    return sendRuntimeError(res, error, logger, `${client.label} inference`);
  } finally {
    if (streaming) res.once('close', abort.cleanup);
    else if (!res.headersSent || res.writableEnded) abort.cleanup();
    else res.once('finish', abort.cleanup);
  }
}

async function listModels(res, { runtimeServices, logger, client }) {
  try {
    const snapshot = await runtimeServices.routing.getEffectiveSnapshot({ includeCatalog: false, includeArtifactIdentity: true });
    return res.json({ object: 'list', data: modelCatalog(snapshot) });
  } catch (error) {
    return sendRuntimeError(res, error, logger, `${client.label} model discovery`);
  }
}

module.exports = {
  HARNESS_VERSION,
  OllamaToOpenAiSse,
  PATIENT_WAIT_MS,
  approvedModels,
  handleChat,
  listModels,
  openAiCompletion,
  openAiToolCalls,
  requireApprovedModel,
  whenAdmitted
};
