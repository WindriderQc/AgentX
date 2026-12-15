'use strict';
/**
 * Chat Service — Streaming (SSE) Handler
 *
 * Extracted from chatService.js to keep file size within 600-line limit.
 * Imported and re-exported by chatService.js for API compatibility.
 */

const { getOrCreateProfile } = require('../helpers/userHelpers');
const { buildOllamaPayload, buildOllamaStats, ollamaPhaseTimings } = require('../helpers/ollamaResponseHandler');
const { resolveTarget } = require('../helpers/ollamaUtils');
const { chatSamplingOptions } = require('./chat/chatSamplingOptions');
const { recordInference } = require('./modelRouter');
const { nativeChatStats } = require('./chat/nativeChatStats');
const { prepareInferenceRuntime } = require('./inferenceRuntimePolicy');
const { assertHostAvailableForConsumer } = require('./benchmarkClaimGuard');
const logger = require('../../config/logger');
const { executeAdmittedOllamaStream } = require('./routing/inferenceStreamExecutor');
const { createOllamaStreamTerminalValidator } = require('./routing/inferenceAttemptExecutor');

// Extracted modules
const { voicePrompt, createPlaygroundVoice } = require('./chat/playgroundVoice');
const { getActivePrompt, buildSystemPrompt } = require('./chat/chatPromptHelpers');
const {
    hasQualifiedThinkingCapability
} = require('./inferenceContractService');
const { persistConversation } = require('./chat/conversationPersistence');
const { resolveContextMessages } = require('./chat/conversationHistory');
const { prepareChatOrchestration } = require('./chat/chatOrchestrationPrelude');
const { finalizeRouteDecision } = require('./routing/routeDecision');
const { publicDegradedMarker, fallbackReasonCode } = require('./routing/taskFallbackLadder');
const {
    buildOllamaStatusError,
    wrapOllamaFetchError
} = require('./chat/chatUpstreamErrors');


// Streaming Chat Service (SSE)
function buildRoutingPayload(routingInfo, effectiveModel, effectiveTarget, autoRouteEnabled) {
    if (!routingInfo && !effectiveModel && !effectiveTarget) {
        return null;
    }

    return {
        taskType: routingInfo?.taskType || null,
        routed: routingInfo?.routed || false,
        autoRouted: autoRouteEnabled === true && routingInfo?.routed === true,
        classificationMs: routingInfo?.classificationMs || 0,
        routedModel: routingInfo?.model || effectiveModel || null,
        routedHost: routingInfo?.host || null,
        routedHostUrl: routingInfo?.target || effectiveTarget || null,
        // A task fallback ladder rung answered (#135).
        ...publicDegradedMarker(routingInfo?.degraded)
    };
}

const handleChatRequestStream = async ({
    userId,
    model,
    message,
    messages = [],
    system,
    authoritativeSystem = false,
    options = {},
    persona,
    promptVersion,
    conversationId,
    clientTurnId = null,
    attachmentIds = [],
    persist = true,
    callerDetail = null,
    allowRag = true,
    loadUserProfile = true,
    useRag,
    ragEnabled,
    ragTopK,
    ragFilters,
    target,
    ragStore,
    conversationFeatures = {},
    autoRoute = false,
    taskType = null,
    enableWebSearch = false,
    think,
    thinkingMode,
    upstreamTimeoutMs = 300000,
    abortSignal,
    onWebSearchStart,
    onWebSearchDone,
    onRoute,
    onToken,
    onSpeech,
    onThinking,
    onComplete,
    onError
}) => {
    const personaName = persona || options.persona || 'default_chat';
    const exactPromptVersion = promptVersion ?? options.promptVersion;
    const effectiveCallerDetail = callerDetail
        || (userId ? 'chat-' + String(userId) : 'chat');
    let resolvedHost = null;
    let streamAbortHandler = null;
    let inferenceDispatched = false;
    let inferenceStartedAt = 0;
    let telemetryRecorded = false;
    let streamTelemetry = null;
    let upstreamTimeout = null;
    let upstreamTimeoutTriggered = false;
    let streamAttempt = null;

    logger.info('DEBUG_STREAM: handleChatRequestStream called', {
        userId, conversationId
    });

    try {
        if (abortSignal?.aborted) return;

        // Standard Chat Flow with Streaming
        const promptResolutionOptions = { preferSystem: authoritativeSystem === true };
        if (conversationFeatures.omitPlaygroundPersona) promptResolutionOptions.omitPlaygroundPersona = true;
        if (exactPromptVersion != null) promptResolutionOptions.promptVersion = exactPromptVersion;
        const activePrompt = await getActivePrompt(system, personaName, promptResolutionOptions);
        const userProfile = loadUserProfile === false || conversationFeatures.profileContext === false ? {} : await getOrCreateProfile(userId);

        // Shared orchestration prelude — routing + RAG + web-search in one call.
        // onWebSearchStart / onWebSearchDone are threaded through so the
        // SSE-only side effects remain in this file.
        const ragRequested = allowRag !== false
            && ragEnabled !== false && useRag !== false
            && (ragEnabled === true || useRag === true || process.env.RAG_ENABLED === 'true');
        const {
            routingInfo,
            effectiveModel,
            effectiveTarget,
            ragUsed,
            ragSources,
            ragContext,
            ragStatus,
            webSearchResults,
            webSearchContext
        } = await prepareChatOrchestration({
            message,
            model,
            target,
            autoRoute,
            taskType,
            caller: effectiveCallerDetail,
            callerDetail: effectiveCallerDetail,
            ragRequested,
            ragStore,
            ragTopK,
            ragFilters,
            ragOptions: options,
            enableWebSearch,
            onWebSearchStart,
            onWebSearchDone
        });
        streamTelemetry = { routingInfo, effectiveModel, effectiveTarget };

        if (!effectiveTarget || routingInfo?.source === 'scheduler-blocked') {
            const err = new Error(routingInfo?.reason || 'No Ollama host is available for streaming chat routing');
            err.statusCode = 503;
            err.code = 'NO_UNCLAIMED_OLLAMA_HOST';
            throw err;
        }

        resolvedHost = resolveTarget(effectiveTarget);
        await assertHostAvailableForConsumer(resolvedHost, {
            callerDetail: effectiveCallerDetail,
            model: effectiveModel,
            path: '/api/chat'
        });
        // The route is settled before the first token; the caller may show
        // which model and host are about to answer. A fallback rung that
        // answers instead is reported by the terminal routing block.
        if (typeof onRoute === 'function' && !abortSignal?.aborted) {
            onRoute({
                model: effectiveModel,
                target: effectiveTarget,
                routing: buildRoutingPayload(routingInfo, effectiveModel, effectiveTarget, autoRoute)
            });
        }

        const effectiveSystemPrompt = buildSystemPrompt(activePrompt.systemPrompt, userProfile, ragContext);
        const systemForTurn = voicePrompt(effectiveSystemPrompt, conversationFeatures);

        // Explicit caller turns always win; an id-based continuation without
        // them rehydrates the stored transcript so earlier turns reach the model.
        const contextMessages = await resolveContextMessages({
            messages, conversationId, userId,
            historyContext: conversationFeatures.historyContext
        });
        const currentAttachments = await require('./chat/playgroundAttachments').references({ attachmentIds, conversationId, userId });
        let formattedMessages = [
            ...(systemForTurn ? [{ role: 'system', content: systemForTurn }] : []),
            ...contextMessages,
            { role: 'user', content: message.trim(), ...(currentAttachments.length ? { attachments: currentAttachments } : {}) }
        ];

        formattedMessages = await require('./chat/playgroundAttachments').prepare(formattedMessages, { conversationId, userId });
        await require('./inferenceImageSupport').requireImageSupport({ messages: formattedMessages, model: effectiveModel,
            hostUrl: resolvedHost, signal: abortSignal, fetch: require('node-fetch') });

        // Inject web search context before the last user message
        if (webSearchContext) {
            formattedMessages.splice(formattedMessages.length - 1, 0, {
                role: 'user',
                content: require('./webSearch').untrustedSearchMessage(webSearchContext)
            });
        }

        const runtime = await prepareInferenceRuntime({
            model: effectiveModel, host: resolvedHost, messages: formattedMessages,
            options: await chatSamplingOptions(options, resolvedHost, effectiveModel, abortSignal), think, thinkingMode,
            taskType: taskType || routingInfo?.taskType || null,
            callerDetail: effectiveCallerDetail,
            laneName: 'interactive', rawResponseRequested: false, stream: true, signal: abortSignal,
        }, 'chat');
        const streamSanitized = {
            ...runtime.options,
            ...(runtime.keepAlive !== undefined && { keep_alive: runtime.keepAlive }),
        };
        const { numCtxSource: streamNumCtxSource, inferenceContract, thinkingPolicy } = runtime;
        Object.assign(streamTelemetry, { inferenceContract, streamSanitized, streamNumCtxSource });
        const ollamaPayload = buildOllamaPayload({
            model: effectiveModel,
            messages: formattedMessages,
            options: streamSanitized,
            streamEnabled: true,
            think: thinkingPolicy.think
        });

        const url = `${resolveTarget(effectiveTarget)}/api/chat`;
        const controller = new AbortController();
        // Stop delivering tokens immediately, but keep an already dispatched
        // stream until its terminal record. Closing its socket would leave us
        // unable to prove Ollama stopped and permanently quarantine the host.
        streamAbortHandler = () => { if (!inferenceDispatched) controller.abort(); };
        if (abortSignal) abortSignal.addEventListener('abort', streamAbortHandler);
        // Keep the deadline alive for the response body too. Ollama sends
        // headers before generation, so a headers-only timer leaves a stalled
        // NDJSON stream holding the gateway indefinitely.
        const boundedUpstreamTimeoutMs = Math.max(1, Math.min(300000, Number(upstreamTimeoutMs) || 300000));
        upstreamTimeout = setTimeout(() => {
            upstreamTimeoutTriggered = true;
            controller.abort();
        }, boundedUpstreamTimeoutMs);

        let response;
        try {
            streamAttempt = await executeAdmittedOllamaStream({
                hostUrl: resolvedHost, model: effectiveModel, payload: ollamaPayload,
                useChat: true, skipGate: true, timeoutMs: null,
                admissionKind: 'chat-stream', principal: 'core-chat', signal: controller.signal,
                afterAdmission: () => {
                    if (abortSignal?.aborted) throw new Error('Chat stopped before dispatch');
                },
                onDispatch: () => { inferenceDispatched = true; inferenceStartedAt = Date.now(); },
            });
            response = streamAttempt.response;
            if (!response.ok) {
                const errDetail = streamAttempt.data?.error || streamAttempt.data?.message || streamAttempt.raw || response.statusText;
                throw buildOllamaStatusError({ url, response, detail: errDetail, model: effectiveModel });
            }
        } catch (err) {
            throw wrapOllamaFetchError({
                url,
                error: err,
                model: effectiveModel,
                timeoutMessage: 'Ollama request timed out (5m limit).'
            });
        }

        const voice = createPlaygroundVoice({ conversationFeatures, message, onToken, onSpeech, abortSignal });
        // Parse NDJSON stream
        let fullContent = '';
        let thinkingContent = '';
        let stats = null;
        let sawDone = false;
        let finishReason = null;
        const terminalValidator = createOllamaStreamTerminalValidator();

        const decoder = new TextDecoder();
        let lineBuffer = '';
        const consumeLine = (line) => {
            if (!line.trim()) return;
            const observed = terminalValidator.observe(line);
            if (!observed.accepted) {
                logger.warn('Rejected malformed or post-terminal streaming chunk');
                return;
            }
            const { data } = observed;

            if (data.message?.thinking) {
                thinkingContent += data.message.thinking;
                if (!abortSignal?.aborted) onThinking(data.message.thinking);
            }

            if (data.message?.content) {
                fullContent += data.message.content;
                if (!abortSignal?.aborted) (voice ? voice.push : onToken)(data.message.content);
            }

            if (observed.terminal) {
                sawDone = true;
                finishReason = data.done_reason || data.stop_reason || data.finish_reason || null;
                stats = buildOllamaStats(data, fullContent);
            }
        };

        try {
            for await (const chunk of streamAttempt.stream) {
                lineBuffer += decoder.decode(chunk, { stream: true });
                let boundary;
                while ((boundary = lineBuffer.indexOf('\n')) !== -1) {
                    consumeLine(lineBuffer.slice(0, boundary));
                    lineBuffer = lineBuffer.slice(boundary + 1);
                }
            }
            lineBuffer += decoder.decode();
            consumeLine(lineBuffer);
        } catch (streamErr) {
            if (!abortSignal?.aborted) logger.error('Stream reading error', { error: streamErr.message });
            throw streamErr;
        }

        if (!sawDone || !terminalValidator.isComplete()) {
            const terminalError = new Error('Ollama stream ended without an exact final terminal record');
            terminalError.code = 'OLLAMA_STREAM_INCOMPLETE';
            throw terminalError;
        }
        const completion = await streamAttempt.completion;
        if (!completion.completed) {
            throw Object.assign(new Error(completion.admissionError || 'Stream settlement failed'), { code: 'OLLAMA_STREAM_INCOMPLETE' });
        }
        clearTimeout(upstreamTimeout);
        upstreamTimeout = null;
        // The browser owns the stopped turn and its partial text. A drained
        // response must never overwrite it or count as a delivered answer.
        if (abortSignal?.aborted) return;

        const presentation = voice?.end(fullContent);
        if (presentation) fullContent = presentation.response;
        const phaseTimings = ollamaPhaseTimings(completion);
        stats = nativeChatStats(stats, {
            promptEvalDuration: completion.prompt_eval_duration,
            firstTokenMs: completion.firstTokenMs,
            phases: phaseTimings, promptCache: streamAttempt.promptCache, numCtx: streamSanitized.num_ctx
        });
        const successDurationMs = stats?.performance?.totalDuration
            ? Math.round(stats.performance.totalDuration / 1e6)
            : Date.now() - inferenceStartedAt;

        // Record streaming inference (fire-and-forget)
        recordInference({
            host: resolveTarget(effectiveTarget),
            model: effectiveModel,
            caller: 'chat',
            callerDetail: effectiveCallerDetail,
            taskType: routingInfo?.taskType || null,
            routed: routingInfo?.routed || false,
            autoRouted: routingInfo?.autoRouted || false,
            classificationMs: routingInfo?.classificationMs || 0,
            routedModel: routingInfo?.model || effectiveModel || null,
            routedHost: routingInfo?.host || null,
            routedHostUrl: routingInfo?.target || effectiveTarget || null,
            fallbackUsed: Boolean(routingInfo?.degraded),
            fallbackReason: fallbackReasonCode(routingInfo?.degraded),
            // RouteDecision v1: built by routeRequest, durable here.
            routeDecision: finalizeRouteDecision(routingInfo?.decision, {
                status: 'success',
                durationMs: successDurationMs
            }),
            observability: {
                contract: inferenceContract,
                lane: 'interactive',
                outcome: {
                    visibleFinal: fullContent.trim().length > 0,
                    thinkingOnly: fullContent.trim().length === 0 && thinkingContent.trim().length > 0,
                    completed: sawDone,
                    truncated: !sawDone || /^(length|max(?:imum)?[_ -]?(?:tokens|context)|token_limit)$/i.test(String(finishReason || '')),
                    finishReason: finishReason ? String(finishReason).slice(0, 64) : null
                }
            },
            num_ctx: streamSanitized.num_ctx || null,
            num_ctx_source: streamNumCtxSource,
            tokensIn: stats?.usage?.promptTokens || 0,
            tokensOut: stats?.usage?.completionTokens || 0,
            ...phaseTimings,
            promptCache: streamAttempt.promptCache,
            durationMs: successDurationMs,
            status: 'success'
        });
        telemetryRecorded = true;

        // Persist conversation
        const routingPayload = buildRoutingPayload(routingInfo, effectiveModel, effectiveTarget, autoRoute);
        let conversation = null;
        let assistantMessageId = null;
        if (persist !== false) {
            const saved = await persistConversation({
                userId, conversationId, clientTurnId, attachmentIds, model: effectiveModel,
                effectiveSystemPrompt, message, assistantContent: fullContent,
                activePrompt,
                metadata: { thinking: thinkingContent || null, thinkingPolicy, options, webSearchResults, routingInfo: routingPayload, ragStatus },
                stats, ragUsed, useRag, ragSources
            });
            conversation = saved.conversation;
            assistantMessageId = saved.assistantMessageId;
        }

        if (!abortSignal?.aborted) {
            onComplete({
                response: fullContent,
                ...(presentation && { speech: presentation.speech }),
                conversationId: conversation?._id || null,
                messageId: assistantMessageId,
                model: effectiveModel,
                target: effectiveTarget,
                routing: routingPayload,
                prompt: {
                    name: activePrompt.name || personaName,
                    version: activePrompt.version,
                    exact: exactPromptVersion != null,
                    requestedVersion: exactPromptVersion == null ? null : Number(exactPromptVersion)
                },
                numCtx: streamSanitized.num_ctx || null,
                inferenceContract,
                thinkingPolicy,
                stats: stats || null,
                ragUsed, ragSources, ragStatus,
                webSearchResults: webSearchResults.length > 0 ? webSearchResults : undefined,
                thinking: thinkingContent || null,
                warning: hasQualifiedThinkingCapability(inferenceContract)
                    ? 'Streaming enabled for a qualified thinking-capable artifact.'
                    : undefined
            });
        }

    } catch (err) {
        if (streamAttempt?.stream && !streamAttempt.stream.destroyed) streamAttempt.stream.destroy();
        if (streamAttempt?.completion) await streamAttempt.completion;
        if (upstreamTimeoutTriggered && err.name === 'AbortError') {
            const timeoutError = new Error('Ollama request timed out (5m limit).');
            timeoutError.name = 'AbortError';
            timeoutError.code = 'OLLAMA_TIMEOUT';
            err = timeoutError;
        }
        if (inferenceDispatched && !telemetryRecorded && !abortSignal?.aborted && streamTelemetry) {
            const terminalStatus = err.code === 'OLLAMA_TIMEOUT' || err.name === 'AbortError'
                ? 'timeout'
                : 'error';
            recordInference({
                host: resolvedHost || resolveTarget(streamTelemetry.effectiveTarget),
                model: streamTelemetry.effectiveModel,
                caller: 'chat',
                callerDetail: effectiveCallerDetail,
                taskType: streamTelemetry.routingInfo?.taskType || null,
                routed: streamTelemetry.routingInfo?.routed || false,
                autoRouted: streamTelemetry.routingInfo?.autoRouted || false,
                classificationMs: streamTelemetry.routingInfo?.classificationMs || 0,
                routedModel: streamTelemetry.routingInfo?.model || streamTelemetry.effectiveModel || null,
                routedHost: streamTelemetry.routingInfo?.host || null,
                routedHostUrl: streamTelemetry.routingInfo?.target || streamTelemetry.effectiveTarget || null,
                fallbackUsed: Boolean(streamTelemetry.routingInfo?.degraded),
                fallbackReason: fallbackReasonCode(streamTelemetry.routingInfo?.degraded),
                routeDecision: finalizeRouteDecision(streamTelemetry.routingInfo?.decision, {
                    status: terminalStatus,
                    durationMs: Date.now() - inferenceStartedAt,
                    reasonCode: err.code || (terminalStatus === 'timeout' ? 'OLLAMA_TIMEOUT' : 'OLLAMA_UPSTREAM_ERROR')
                }),
                observability: {
                    contract: streamTelemetry.inferenceContract,
                    lane: 'interactive',
                    outcome: null
                },
                num_ctx: streamTelemetry.streamSanitized?.num_ctx || null,
                num_ctx_source: streamTelemetry.streamNumCtxSource,
                promptCache: streamAttempt?.promptCache || err.inferencePromptCache || null,
                durationMs: Date.now() - inferenceStartedAt,
                status: terminalStatus,
                error: err.message
            });
            telemetryRecorded = true;
        }
        if (!abortSignal?.aborted) {
            logger.error('Streaming chat error', { error: err.message, stack: err.stack });
            onError(err);
        }
    } finally {
        if (upstreamTimeout) clearTimeout(upstreamTimeout);
        if (abortSignal && streamAbortHandler) {
            abortSignal.removeEventListener('abort', streamAbortHandler);
        }
    }
};


module.exports = { handleChatRequestStream: require('./chat/openclawChat').withOpenClawChat(handleChatRequestStream) };
