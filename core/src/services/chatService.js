const Conversation = require('../../models/Conversation');
const { getOrCreateProfile } = require('../helpers/userHelpers');
const { extractResponse, buildOllamaPayload, ollamaPhaseTimings } = require('../helpers/ollamaResponseHandler');
const { summarizeOllamaOutcome } = require('./laneObservabilityService');
const { resolveTarget } = require('../helpers/ollamaUtils');
const { chatSamplingOptions } = require('./chat/chatSamplingOptions');
const { recordInference } = require('./modelRouter');
const { nativeChatStats } = require('./chat/nativeChatStats');
const { prepareInferenceRuntime } = require('./inferenceRuntimePolicy');
const { assertHostAvailableForConsumer } = require('./benchmarkClaimGuard');
const logger = require('../../config/logger');
const { executeAdmittedOllamaAttempt } = require('./routing/inferenceAttemptExecutor');
const { publicDegradedMarker, fallbackReasonCode } = require('./routing/taskFallbackLadder');

// Extracted modules
const { voicePrompt, createPlaygroundVoice } = require('./chat/playgroundVoice');
const { getActivePrompt, buildSystemPrompt } = require('./chat/chatPromptHelpers');
const {
    hasQualifiedThinkingCapability
} = require('./inferenceContractService');
const { persistConversation } = require('./chat/conversationPersistence');
const { resolveContextMessages } = require('./chat/conversationHistory');
const { prepareChatOrchestration } = require('./chat/chatOrchestrationPrelude');
const {
    finalizeRouteDecision,
    ROUTE_OUTCOME_CODES,
    ROUTE_OUTCOME_STAGES
} = require('./routing/routeDecision');
const {
    buildOllamaStatusError,
    wrapOllamaFetchError
} = require('./chat/chatUpstreamErrors');

// Core Chat Service
function resolveRequestedMaxTokens(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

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

const handleChatRequest = async ({
    userId,
    model,
    message,
    messages = [],
    system,
    options = {},
    persona,
    promptVersion,
    conversationId,
    clientTurnId = null,
    attachmentIds = [],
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
    abortSignal = null
}) => {
    let personaName = persona || options.persona || 'default_chat';
    const exactPromptVersion = promptVersion ?? options.promptVersion;

    // Shared orchestration prelude — routing decision.
    //     RAG + web-search happen later (after tool/image branches), so we
    //     call the prelude twice: once for routing only, once for RAG/search
    //     when we reach the standard chat flow. Same helper, different flags.
    const routingPrelude = await prepareChatOrchestration({
        message,
        model,
        target,
        autoRoute,
        taskType,
        caller: 'chat-service',
        callerDetail: userId ? 'chat-' + String(userId) : 'chat'
    });
    let effectiveModel = routingPrelude.effectiveModel;
    let effectiveTarget = routingPrelude.effectiveTarget;
    const routingInfo = routingPrelude.routingInfo;

    if (!effectiveTarget || routingInfo?.source === 'scheduler-blocked') {
        const err = new Error(routingInfo?.reason || 'No Ollama host is available for chat routing');
        err.statusCode = 503;
        err.code = 'NO_UNCLAIMED_OLLAMA_HOST';
        throw err;
    }

    const resolvedHost = resolveTarget(effectiveTarget);
    await assertHostAvailableForConsumer(resolvedHost, {
        callerDetail: userId ? 'chat-' + String(userId) : 'chat',
        model: effectiveModel,
        path: '/api/chat'
    });

    // 2. Standard Chat Flow
    const activePrompt = await getActivePrompt(
        system,
        personaName,
        { ...(exactPromptVersion != null ? { promptVersion: exactPromptVersion } : {}),
            ...(conversationFeatures.omitPlaygroundPersona ? { omitPlaygroundPersona: true } : {}) }
    );
    const userProfile = conversationFeatures.profileContext === false ? {} : await getOrCreateProfile(userId);

    // Shared prelude, second pass: RAG + web-search.
    // Routing already ran above (no model/target passed here, so it's skipped).
    const ragRequested = ragEnabled !== false && useRag !== false && (ragEnabled === true || useRag === true || process.env.RAG_ENABLED === 'true');
    const {
        ragUsed,
        ragSources,
        ragContext,
        ragStatus,
        webSearchResults,
        webSearchContext
    } = await prepareChatOrchestration({
        message,
        caller: 'chat-service',
        ragRequested,
        ragStore,
        ragTopK,
        ragFilters,
        ragOptions: options,
        enableWebSearch
    });

    const effectiveSystemPrompt = buildSystemPrompt(activePrompt.systemPrompt, userProfile, ragContext);
    const systemForTurn = voicePrompt(effectiveSystemPrompt, conversationFeatures);

    // Explicit caller turns always win; an id-based continuation without them
    // rehydrates the stored transcript so earlier turns reach the model.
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

    // Model call
    let assistantMessageContent, thinking, warning, stats;
    let inferenceContract = null;
    let thinkingPolicy;
    let observabilityOutcome = null;
    let phaseTimings = {};
    let promptCache = null;
    let sanitized = {};
    let numCtxSource = null;
    let inferenceDispatched = false;
    const inferenceStartedAt = Date.now();
    try {
        const runtime = await prepareInferenceRuntime({
            model: effectiveModel, host: resolvedHost, messages: formattedMessages,
            options: await chatSamplingOptions(options, resolvedHost, effectiveModel, abortSignal), think, thinkingMode,
            taskType: taskType || routingInfo?.taskType || null,
            callerDetail: userId ? 'chat-' + String(userId) : 'chat',
            laneName: 'interactive', rawResponseRequested: false, stream: false, signal: abortSignal,
        }, 'chat');
        sanitized = {
            ...runtime.options,
            ...(runtime.keepAlive !== undefined && { keep_alive: runtime.keepAlive }),
        };
        ({ numCtxSource, inferenceContract, thinkingPolicy } = runtime);
        const ollamaPayload = buildOllamaPayload({
            model: effectiveModel,
            messages: formattedMessages,
            options: sanitized,
            streamEnabled: false,
            think: thinkingPolicy.think
        });

        const resolvedTarget = resolveTarget(effectiveTarget);
        const url = `${resolvedTarget}/api/chat`;

        try {
            const attempt = await executeAdmittedOllamaAttempt({
                hostUrl: resolvedHost,
                model: effectiveModel,
                payload: ollamaPayload,
                useChat: true,
                stream: false,
                timeoutMs: 300_000,
                signal: abortSignal,
                admissionKind: 'chat',
                principal: 'core-chat',
                afterAdmission: () => { inferenceDispatched = true; }
            });
            const { response, data, raw } = attempt;
            promptCache = attempt.promptCache;
            if (!response.ok) {
                const errDetail = typeof data?.error === 'string'
                    ? data.error
                    : (raw || response.statusText || `HTTP ${response.status}`);
                throw buildOllamaStatusError({ url, response, detail: errDetail, model: effectiveModel });
            }
            observabilityOutcome = summarizeOllamaOutcome(data);
            phaseTimings = ollamaPhaseTimings(data);

            const extracted = extractResponse(data, effectiveModel, {
                thinkingSupported: hasQualifiedThinkingCapability(inferenceContract)
            });
            assistantMessageContent = extracted.content;
            thinking = extracted.thinking;
            warning = extracted.warning;
            stats = nativeChatStats(extracted.stats, {
                promptEvalDuration: data?.prompt_eval_duration,
                phases: phaseTimings, promptCache, numCtx: sanitized.num_ctx
            });

            if (warning) logger.warn('Response extraction warning', { model, warning });
        } catch (err) {
            promptCache ??= err.inferencePromptCache || null;
            throw wrapOllamaFetchError({
                url,
                error: err,
                model: effectiveModel,
                timeoutMessage: 'Ollama request timed out (5m limit).'
            });
        }
    } catch (err) {
        logger.error('Model request failed', { model: effectiveModel, error: err.message });
        const terminalStatus = err.code === 'OLLAMA_TIMEOUT' || err.name === 'AbortError'
            ? 'timeout'
            : 'error';
        const durationMs = Date.now() - inferenceStartedAt;
        // Record failed inference before re-throwing
        recordInference({
            host: resolveTarget(effectiveTarget),
            model: effectiveModel,
            caller: 'chat',
            callerDetail: userId ? 'chat-' + String(userId) : 'chat',
            taskType: routingInfo?.taskType || null,
            routed: routingInfo?.routed || false,
            autoRouted: routingInfo?.autoRouted || false,
            classificationMs: routingInfo?.classificationMs || 0,
            routedModel: routingInfo?.model || effectiveModel || null,
            routedHost: routingInfo?.host || null,
            routedHostUrl: routingInfo?.target || effectiveTarget || null,
            fallbackUsed: Boolean(routingInfo?.degraded),
            fallbackReason: fallbackReasonCode(routingInfo?.degraded),
            // RouteDecision v1: routeRequest builds this; the row
            // is where it becomes durable. Failed chats are the rows an
            // alerting surface most needs attributed.
            routeDecision: finalizeRouteDecision(routingInfo?.decision, {
                status: terminalStatus,
                durationMs,
                reasonCode: inferenceDispatched
                    ? (err.code || (terminalStatus === 'timeout' ? 'OLLAMA_TIMEOUT' : 'OLLAMA_UPSTREAM_ERROR'))
                    : 'INFERENCE_PRE_DISPATCH_ERROR',
                ...(!inferenceDispatched && {
                    outcomeStage: ROUTE_OUTCOME_STAGES.SELECTION,
                    outcomeCode: ROUTE_OUTCOME_CODES.PRE_DISPATCH_ERROR
                })
            }),
            observability: {
                contract: inferenceContract,
                outcome: observabilityOutcome,
                lane: 'interactive'
            },
            num_ctx: sanitized.num_ctx || null,
            num_ctx_source: numCtxSource,
            promptCache,
            durationMs,
            status: terminalStatus,
            error: err.message
        });
        throw err;
    }

    const successDurationMs = stats?.performance?.totalDuration
        ? Math.round(stats.performance.totalDuration / 1e6)
        : Date.now() - inferenceStartedAt;

    // Record successful inference (fire-and-forget)
    recordInference({
        host: resolveTarget(effectiveTarget),
        model: effectiveModel,
        caller: 'chat',
        callerDetail: userId ? 'chat-' + String(userId) : 'chat',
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
            outcome: observabilityOutcome,
            lane: 'interactive'
        },
        num_ctx: sanitized.num_ctx || null,
        num_ctx_source: numCtxSource,
        tokensIn: stats?.usage?.promptTokens || 0,
        tokensOut: stats?.usage?.completionTokens || 0,
        ...phaseTimings,
        promptCache,
        durationMs: successDurationMs,
        status: 'success'
    });

    const presentation = createPlaygroundVoice({ conversationFeatures, message })?.end(assistantMessageContent);
    if (presentation) assistantMessageContent = presentation.response;
    // Persist conversation
    const routingPayload = buildRoutingPayload(routingInfo, effectiveModel, effectiveTarget, autoRoute);
    const { conversation, assistantMessageId } = await persistConversation({
        userId, conversationId, clientTurnId, attachmentIds, model: effectiveModel,
        effectiveSystemPrompt, message, assistantContent: assistantMessageContent,
        activePrompt,
        metadata: { thinking, thinkingPolicy, options, webSearchResults, routingInfo: routingPayload, ragStatus },
        stats, ragUsed, useRag, ragSources
    });

    return {
        response: assistantMessageContent,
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
        numCtx: sanitized.num_ctx || null,
        inferenceContract,
        thinkingPolicy,
        stats: stats || null,
        ragUsed,
        ragSources,
        ragStatus,
        webSearchResults: webSearchResults.length > 0 ? webSearchResults : undefined,
        warning: hasQualifiedThinkingCapability(inferenceContract)
            ? 'This deployed model artifact has qualified thinking capabilities. Enable streaming for better response quality.'
            : undefined
    };
};


// Streaming handler extracted to chatServiceStream.js
const { handleChatRequestStream } = require('./chatServiceStream');

module.exports = { handleChatRequest: require('./chat/openclawChat').withOpenClawChat(handleChatRequest), handleChatRequestStream };
