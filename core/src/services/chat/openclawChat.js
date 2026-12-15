'use strict';

const { executeWithTelemetry } = require('../execution/openclawTelemetry');
const { createOpenClawExecutionClient } = require('../../../../shared/openclawExecutionClient');
const { parseExecutionSource, executionModelId } = require('../../../../shared/executionSource');
const { parametersFor, responseFor } = require('../execution/openclawInference');
const { voicePrompt, createPlaygroundVoice } = require('./playgroundVoice');
const { getActivePrompt, buildSystemPrompt } = require('./chatPromptHelpers');
const { getOrCreateProfile } = require('../../helpers/userHelpers');
const { prepareChatOrchestration } = require('./chatOrchestrationPrelude');
const { persistConversation } = require('./conversationPersistence');

async function handleOpenClawChat(request, client = createOpenClawExecutionClient()) {
  const selection = parseExecutionSource(request);
  const model = executionModelId(selection);
  const persona = request.persona || request.options?.persona || 'default_chat';
  const promptVersion = request.promptVersion ?? request.options?.promptVersion;
  const activePrompt = await getActivePrompt(request.system, persona, {
    omitPlaygroundPersona: request.conversationFeatures?.omitPlaygroundPersona === true,
    preferSystem: request.authoritativeSystem === true, ...(promptVersion != null ? { promptVersion } : {})
  });
  const profile = request.loadUserProfile === false || request.conversationFeatures?.profileContext === false ? {} : await getOrCreateProfile(request.userId);
  const nativeProfile = selection.mode === 'agent' && request.conversationFeatures?.omitPlaygroundPersona === true;
  const sources = request.conversationFeatures?.nativeChatSources === true;
  const ragRequested = request.allowRag !== false && (nativeProfile ? sources && request.useRag === true
    : request.ragEnabled === true || request.useRag === true || process.env.RAG_ENABLED === 'true');
  const webRequested = request.enableWebSearch === true && (!nativeProfile || sources);
  // Core assembles context. The explicit OpenClaw source bypasses local routing.
  const context = await prepareChatOrchestration({ message: request.message, caller: 'chat-openclaw',
    ragRequested, ragStore: request.ragStore, ragTopK: request.ragTopK, ragFilters: request.ragFilters,
    ragOptions: request.options, enableWebSearch: webRequested,
    onWebSearchStart: request.onWebSearchStart, onWebSearchDone: request.onWebSearchDone });
  const effectiveSystemPrompt = nativeProfile ? '' : buildSystemPrompt(activePrompt.systemPrompt, profile, context.ragContext);
  const systemForTurn = selection.mode === 'agent' ? effectiveSystemPrompt : voicePrompt(effectiveSystemPrompt, request.conversationFeatures);
  const contextMessages = await require('./conversationHistory').resolveContextMessages({ ...request,
    historyContext: request.conversationFeatures?.historyContext });
  let messages = [...(systemForTurn ? [{ role: 'system', content: systemForTurn }] : []), ...(nativeProfile ? contextMessages.filter(turn => ['user', 'assistant'].includes(turn.role)) : contextMessages)];
  if (nativeProfile && ragRequested && context.ragContext) messages.push({ role: 'user', content: buildSystemPrompt('', {}, context.ragContext) });
  if ((!nativeProfile || webRequested) && context.webSearchContext) messages.push({ role: 'user', content: `Reference web results:\n\n${context.webSearchContext}` });
  const attachments = await require('./playgroundAttachments').references(request);
  messages.push({ role: 'user', content: request.message, ...(attachments.length ? { attachments } : {}) });
  messages = await require('./playgroundAttachments').prepare(messages, request, 'openclaw');
  const streaming = typeof request.onToken === 'function';
  const voice = createPlaygroundVoice(request);
  let result, failure;
  try {
    result = await executeWithTelemetry(client, { execution: selection, model, messages, sessionId: request.conversationId,
      parameters: parametersFor(request), budget: request.budget }, { signal: request.abortSignal,
      timeoutMs: request.upstreamTimeoutMs,
      ...(streaming ? { onToken: token => { if (!request.abortSignal?.aborted) (voice ? voice.push : request.onToken)(token); },
        onThinking: token => { if (!request.abortSignal?.aborted) request.onThinking?.(token); } } : {}) }, { caller: 'chat', callerDetail: request.callerDetail || 'chat-openclaw' });
  } catch (error) {
    failure = error;
    result = { text: error.partialResponse || '', thinking: error.partialThinking || null, partial: true, finishReason: null,
      receipt: error.executionReceipt || { source: 'openclaw', mode: selection.mode, requested: selection,
        observed: null, usage: null, cost: null, completion: error.executionState || 'unknown' } };
  }
  const body = responseFor(result, model);
  const presentation = voice?.end(result.text);
  const answer = presentation?.response ?? result.text;
  const metadata = { thinking: result.thinking, options: request.options || {}, executionReceipt: result.receipt,
    partial: result.partial, webSearchResults: context.webSearchResults,
    toolExecution: { status: selection.mode === 'agent' ? 'native' : 'not_supported', receipts: [],
      coverage: selection.mode === 'agent' ? 'not-observed-by-responses-api' : 'no-runtime-tools' } };
  const saved = request.persist === false ? { persistence: { saved: false } } : await persistConversation({
    userId: request.userId, conversationId: request.conversationId, clientTurnId: request.clientTurnId, attachmentIds: request.attachmentIds, model, effectiveSystemPrompt,
    message: request.message, assistantContent: answer, activePrompt, metadata,
    stats: body.stats, ragUsed: context.ragUsed, useRag: ragRequested, ragSources: context.ragSources });
  if (failure) { request.onError?.(failure); if (!streaming) throw failure; return; }
  const response = { response: answer, ...(presentation && { speech: presentation.speech }), thinking: result.thinking, model, target: 'openclaw', execution: selection,
    executionReceipt: result.receipt, conversationId: saved.conversation?._id || null,
    messageId: saved.assistantMessageId || null, persistence: saved.persistence,
    stats: body.stats, partial: result.partial, ragUsed: context.ragUsed, ragSources: context.ragSources,
    webSearchResults: context.webSearchResults, prompt: { name: activePrompt.name || persona, version: activePrompt.version },
    warning: result.partial ? 'The reply is partial or model termination could not be verified.' : saved.persistence?.warning };
  if (streaming) await request.onComplete?.(response);
  return response;
}

function withOpenClawChat(localHandler, client) {
  return request => {
    const selection = parseExecutionSource(request);
    return selection?.source === 'openclaw' ? handleOpenClawChat(request, client) : localHandler(request);
  };
}

module.exports = { handleOpenClawChat, withOpenClawChat };
