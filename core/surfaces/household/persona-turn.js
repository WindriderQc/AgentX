'use strict';
// Shared Household turn engine for browser routes and native consumers.
const { readingRequested } = require('../../src/services/voice/presentation');
const crypto = require('crypto');
const { teamPersona } = require('./persona-catalog');
const artxContext = require('./artx-context');
const { agentInstructions, agentIdFor, personalVoice } = require('./conversation-agent');
const { nativeInputOnly, householdUserText } = require('../../src/services/conversations/protectedSources');
const { conversationBackend } = require('./conversation-executor');
const { workshopContext, workshopPrompt } = require('./kidx-workshop');
const llmx = require('./llmx-conversation');
const { FAMILY_SURFACE_CONTRACT, familyTurn, householdMembers } = require('./family-context');
const { bindFamilyServices, familyToolNames, familyToolset, toolEnabled } = require('./family-tools'); const turnReceipts = require('./turn-receipts');
const familyPictureLookup = require('./family-picture-lookup');
const { familyRepairContext, familyRepairDirective } = require('./family-repair-context');
const familyPages = require('./family-pages'), displayTool = require('./family-display-tool');
const { familyClockContext, familyIdentity, CLOCK_GUIDANCE } = require('./family-clock');
const { mathPictureForConversation, mathPictureContext } = require('./math-scene');
const replyChannels = require('./reply-channels');
const { plainReply } = replyChannels, { displayForReply, recordedTurn } = require('./turn-presentation');
const { conversationLanguage } = require('./conversation-language');
const { speechText, explicitSpeechLanguage } = require('../../public/js/voice/speech-language');
const { readTurnRecall, deferredRecall, approvedLookup, selectedContext, completeContext } = require('./turn-recall');
const teamAddress = require('./team-address');
const { observedTurnPhases } = require('./turn-phase-evidence');
const { turnDirective, localTimeContext } = require('./persona-prompt');
const { interruptedRequestContext, familyHistoryBudget } = require('./persona-records');
const dedicatedGuardian = require('./dedicated-guardian');
const familyPictureIntent = require('./family-picture-intent');
const waitingReaction = require('./waiting-reaction');
const { profileUnavailable } = require('../../src/services/conversationWorks/performance');
const { turnUsage } = require('../../src/services/conversations/turnAccounting');
function createPersonaTurnHandler({
  logger, runtimeServices, conversations, conversationEnv, executeConversation, requireNativeAgent, retired = () => false, preferencesFor = null, conversationWorks = null, artx = null, ambient = null,
  familyTasks, ownerMemory, familyMemory, notesFor, personalAttachments, knowledgeState, openHold, openingPayload, kitchenTimer, tidySession,
  sounds, visuals, brain, memberWork, conversationImages, screenPages = require('../../public/js/screen-pages'), warmup = null, presentationCompanion = null, activePersonaTurns, validClientTurnId,
  envelope, fail, cleanText, assessSafety, childBoundaryReply, escalationReply, detectMemoryRequest,
  packById, packSummary, modeSummary, publicSession, systemPromptFor, spokenReplyLanguage,
  sessionHistoryMessages, loadSessionAuditRows,
  MEMORY_RECALL_LIMIT, PERSONAL_OPERATOR_SURFACE_CONTRACT, VOIX_FAMILY_PACK_ID,
  shortcuts = require('./personal-shortcuts'), waitingReactions = waitingReaction.createWaitingReactions({ logger })
}) {
  if (waitingReaction.mode(conversationEnv) !== 'off') void waitingReactions.prepare();
  const pagesFor = pack => pack.childSafe ? screenPages.family || require('../../public/js/screen-pages').createCatalog([]) : screenPages;
  const mathFor = pack => !pack.childSafe || pack.id === VOIX_FAMILY_PACK_ID;
  const presentationFor = (pack, options) => replyChannels.contract({ family: pack.childSafe, math: mathFor(pack),
    pageCatalog: pagesFor(pack), imageSources: visuals.sources({ family: pack.childSafe }), ...options });
  // Native turns and voice warm-up share a stable, cacheable instruction prefix.
  const nativeInstructionsFor = ({ turnSession, pack, selectedMode, channel, soundPlayback, addressed = '', workshop = null, scene = '', presentation, imageSession = turnSession, imageBackend = conversationBackend(turnSession.backend, conversationEnv), imagesEnabled = true }) =>
    agentInstructions(turnSession, pack.childSafe ? {...turnSession.persona, identity: familyIdentity(turnSession.persona)} : turnSession.persona,
      pack.childSafe ? FAMILY_SURFACE_CONTRACT : PERSONAL_OPERATOR_SURFACE_CONTRACT, selectedMode, { soundPlayback, channel })
    + addressed + workshopPrompt(workshop) + scene
    + (!presentation ? '' : '\n\n' + presentation
      + (imagesEnabled && conversationImages ? '\n' + conversationImages.contract(imageSession, imageBackend) : ''));
  // What an ordinary spoken turn of the conversation's own agent sends, in a personal session nobody has spoken in yet.
  const openingInstructions = (session, pack, selectedMode) => nativeInstructionsFor({ turnSession: session, pack, selectedMode,
    channel: 'voice', soundPlayback: true, presentation: presentationFor(pack, { pages: !pack.childSafe, personalVideo: !session.llmx && session.scopeId === 'personal' }),
    addressed: memberWork ? teamAddress.consultContract(teamAddress.teamMembers(conversationEnv), agentIdFor(session)) : '',
    workshop: workshopContext(undefined, session) });
  const handle = async (req, res, access, requiredSession = null) => {
    // Set only by this handler when the conversation's agent consults a member (#41): never a request field.
    const consult = req.consult || null;
    const isLlmX = Boolean(req.llmx), isOpening = req.llmx?.opening === true;
    const sceneEnabled = isLlmX && !isOpening && llmx.sceneCapable(req.llmx.sceneContext);
    const userText = consult ? consult.question : isOpening ? '' : String(req.body?.text || '').trim();
    if (userText.length > 4000) return fail(res, 413, 'The text exceeds the 4,000-character limit. Nothing was shortened or sent to the model.', 'VOICE_PERSONA_TEXT_TOO_LARGE');
    if (!userText && !isOpening) return fail(res, 400, 'text is required', 'VOICE_PERSONA_TEXT_REQUIRED');
    if (!isLlmX && req.body?.language !== undefined && !['auto', 'fr', 'en'].includes(req.body.language)) {
      return fail(res, 400, 'language must be auto, fr or en', 'VOICE_PERSONA_INVALID_LANGUAGE');
    }
    // A typed Famille browser turn keeps its id like a voice one, so a math card's sliders (#1270) are saved with it.
    let clientTurnId = consult ? consult.turnId : (isLlmX || (access === 'child' && (!requiredSession || requiredSession.browser === true) && ['text', 'voice'].includes(req.body?.channel)) || (access === 'private' && req.body?.channel === 'text') || ((access === 'private' || requiredSession?.browser === true) && req.body?.channel === 'voice'
      && (req.body?.stream === true || ['read', 'observe'].includes(conversationEnv.PERSONAL_CONVERSATION_WORK_MODE))))
      && validClientTurnId(req.body?.turnId) ? req.body.turnId : '';
    const previous = !consult && activePersonaTurns.get(req.params.sessionId);
    if (previous && clientTurnId && clientTurnId === previous.clientTurnId && access === 'private' && !isLlmX) {
      await previous.ready;
      if (previous.openCode) await previous.finished;
    }
    if (!consult && activePersonaTurns.has(req.params.sessionId)) return fail(res, 409, 'Wait for this conversation to finish its reply.', 'VOICE_TURN_IN_PROGRESS');
    const startedAt = Date.now();
    const abort = new AbortController();
    const entry = { abort, clientTurnId, imageTurnId: crypto.randomUUID(), generated: '', interrupted: false, auditWritten: false, detached: Boolean(consult),
      llmx: isLlmX, profile: req.llmx?.profile || 'personal', opening: isOpening, dispatched: false };
    entry.ready = new Promise(resolve => { entry.markReady = resolve; });
    entry.finished = new Promise(resolve => { entry.finish = resolve; });
    if (consult) consult.cancel = () => { entry.interrupted = true; abort.abort(); };
    else { activePersonaTurns.set(req.params.sessionId, entry); brain.cancel(req.params.sessionId); }
    const disconnected = () => {
      if (res.writableEnded || entry.detached) return;
      entry.streamClosed = true;
      if (!entry.recoverPage || !entry.dispatched) abort.abort();
    };
    res.on?.('close', disconnected);
    const streaming = req.body?.stream === true;
    const event = (type, data) => {
      if (!streaming || abort.signal.aborted || entry.detached || entry.streamClosed) return;
      if (!res.headersSent) res.status(200).set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write(JSON.stringify({ type, ...data }) + '\n');
    };
    try {
      const session = await conversations.getSession({ sessionId: req.params.sessionId });
      if (!session || session.status !== 'active') {
        return fail(res, 404, 'Voice persona session not found', 'VOICE_PERSONA_SESSION_NOT_FOUND');
      }
      entry.ephemeral = session.ephemeral === true;
      const ownerScreen = access === 'private' && !isLlmX && !consult && session.packId === 'personal_operator' && session.scopeId === 'personal';
      const noPages = ownerScreen && require('./direct-screen-view').declinesPage(userText), target = ownerScreen && !noPages ? shortcuts.automaticPage(screenPages, userText) : undefined;
      const homeDevice = ownerScreen && shortcuts.deviceHint(screenPages, userText);
      entry.recoverPage = Boolean(target && streaming && session.backend === 'hermes' && clientTurnId);
      if (isLlmX && !llmx.matchesSession(session, entry.profile)) {
        return fail(res, 404, 'LLMx conversation not found', 'LLMX_SESSION_NOT_FOUND');
      }
      const pack = packById(session.packId);
      if (!pack) return fail(res, 409, 'Session persona pack is unavailable', 'VOICE_PERSONA_PACK_NOT_FOUND');
      const familyHermes = require('./family-hermes').usesFamilyProvider(session, pack, conversationEnv);
      const selectedBackend = familyHermes ? 'agentx' : session.backend || conversationBackend(null, conversationEnv);
      entry.openCode = ownerScreen && selectedBackend === 'opencode';
      const inputOnly = entry.openCode || nativeInputOnly(selectedBackend, conversationEnv);
      const preferences = preferencesFor ? await preferencesFor(pack.childSafe).read() : null;
      const features = inputOnly ? { ...preferences?.values, historyContext: false, recapContext: false, reviewContext: false,
        knowledgeContext: false, householdContext: false, memoryContext: false } : preferences?.values || {};
      const selectedMode = pack.modes.find((entry) => entry.id === session.modeId);
      if (!selectedMode) return fail(res, 409, 'Session mode is unavailable', 'VOICE_PERSONA_SESSION_MODE_UNAVAILABLE');
      if (access === 'child' && !pack.childSafe) {
        return fail(res, 403, 'Private persona turns require the guarded private route', 'VOICE_PERSONA_PRIVATE_ROUTE_REQUIRED');
      }
      if (access === 'private' && pack.childSafe) {
        return fail(res, 400, 'Child-safe persona turns use the public child route', 'VOICE_PERSONA_CHILD_ROUTE_REQUIRED');
      }
      if (requiredSession && (
        session.packId !== requiredSession.packId
        || session.modeId !== requiredSession.modeId
        || session.scopeId !== requiredSession.scopeId
      )) {
        return fail(res, 403, 'Native Family voice can use only its exact child-safe session contract', 'VOIX_FAMILY_SESSION_REQUIRED');
      }
      if (selectedBackend === 'openclaw' && retired()) return fail(res, 409, 'This conversation is read-only. Start a new conversation.', 'HOUSEHOLD_ENGINE_UNAVAILABLE');
      if (req.body?.ephemeral !== undefined && req.body.ephemeral !== entry.ephemeral) {
        return fail(res, 409, 'The submitted privacy policy does not match this context.', 'CONVERSATION_PRIVACY_MISMATCH');
      }
      if (entry.ephemeral && (session.backend !== 'agentx' || isLlmX || consult)) {
        return fail(res, 409, 'This runtime cannot guarantee ephemeral memory and history.', 'CONVERSATION_EPHEMERAL_UNSUPPORTED');
      }
      if (entry.ephemeral && clientTurnId && await conversations.getTurn({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId, clientTurnId })) {
        return fail(res, 409, 'This ephemeral turn was already submitted.', 'CONVERSATION_TURN_REPLAY');
      }
      const reader = require('./private-reader').privateReader({ env: conversationEnv, session, text: userText,
        ownerScreen, childSafe: pack.childSafe, backend: selectedBackend, attachmentIds: req.body?.attachmentIds,
        turnId: validClientTurnId(req.body?.turnId) ? req.body.turnId : entry.imageTurnId, signal: abort.signal });
      if (entry.openCode) {
        conversationBackend(selectedBackend, conversationEnv);
        clientTurnId = entry.clientTurnId = validClientTurnId(req.body?.turnId) ? req.body.turnId : crypto.randomUUID();
        entry.traceId = require('./opencode-turn').traceFor(session, clientTurnId);
        const saved = await require('./opencode-turn').replay({ session, conversations, executeConversation,
          turnId: clientTurnId, text: userText, attachmentIds: req.body?.attachmentIds, signal: abort.signal });
        if (saved) return envelope(res, saved, 202);
      }
      let localReply = reader?.answer || await require('./persona-turn-sources').qualifyTurnSources(session, userText, { shortcuts, env: conversationEnv, inputOnly, consult, isLlmX, attachmentIds: req.body?.attachmentIds, entry, visuals, familyWeather: pack.id === VOIX_FAMILY_PACK_ID && req.body?.channel === 'voice' && selectedBackend === 'agentx' && toolEnabled(features, 'source_read') ? ambient : null,
        familyVisualEvent: streaming && requiredSession?.browser && access === 'child' ? data => event('family-visuals', data) : null,
        kitchenTimer: ownerScreen ? kitchenTimer : null, ownerPages: ownerScreen && !noPages ? screenPages : null, ownerTarget: req.familyDevice ? null : target, pageOptions: !req.familyDevice && { voice: req.body?.channel === 'voice', backend: selectedBackend }, choreCheckIn: { said: require('./chore-check-in').wordsFor({ access, requiredSession, pack, familyPackId: VOIX_FAMILY_PACK_ID, body: req.body, text: userText, preferences: preferences?.values }), familyTasks, conversations, logger } });
      if (clientTurnId) entry.snapshot = { sessionId: session.sessionId, packId: pack.id, modeId: session.modeId, scopeId: session.scopeId };
      const preference = req.body?.language ?? session.voice?.language;
      const preferredSpeechLanguage = isLlmX ? null : await conversationLanguage({ text: userText, preference, session, conversations, env: conversationEnv });
      const requestedAttachments = runtimeServices.attachments.ids(req.body?.attachmentIds);
      const attachmentStore = !isLlmX && access === 'private' && session.packId === 'personal_operator' && session.scopeId === 'personal'
        ? personalAttachments(session.sessionId) : null;
      if (requestedAttachments.length && !attachmentStore) return fail(res, 400, 'Attachments are available in personal Nestor.', 'ATTACHMENTS_PERSONAL_ONLY');
      entry.attachments = requestedAttachments.length ? await attachmentStore.references(requestedAttachments) : [];
      const workEligible = !inputOnly && !entry.ephemeral && Boolean(conversationWorks?.eligible(session, req.body?.channel));
      const workCandidate = !inputOnly && !entry.ephemeral && !consult && !isLlmX && !localReply && !entry.familyPage?.standalone
        && !teamAddress.addressedMember(userText, teamAddress.teamMembers(conversationEnv), agentIdFor(session));
      const retainedWork = workCandidate && !workEligible ? await conversationWorks?.retained?.(session, req.body?.turnId, req.body?.channel) : null;
      if (workCandidate && !workEligible && !retainedWork && features.inferenceProfile && features.inferenceProfile !== 'local'
          && personalVoice(session, req.body?.channel) && session.backend === 'openclaw'
          && !session.inference?.open && session.modeId !== 'open') throw profileUnavailable();
      if (workCandidate && (workEligible || retainedWork)) {
        clientTurnId ||= req.body.turnId; entry.clientTurnId = clientTurnId;
        const intake = await conversationWorks.intake({ session, turnId: clientTurnId, text: userText, attachments: entry.attachments,
          speechLanguage: preferredSpeechLanguage, performanceProfile: features.inferenceProfile });
        entry.workId = intake.row._id; entry.traceId = clientTurnId; entry.snapshot ||= {
          sessionId: session.sessionId, packId: pack.id, modeId: session.modeId, scopeId: session.scopeId };
        entry.guardianAgentId = intake.row.guardian?.agentId;
        entry.guardianSessionId = intake.row.guardian?.sessionId;
        entry.performance = intake.row.performance; entry.primaryWork = intake.row.entryPolicy === 'main-first/v1';
        if (entry.primaryWork) entry.readPrimaryWork = require('./persona-primary-wait').primaryWait({ entry, works: conversationWorks, sessionId: session.sessionId, res, activePersonaTurns });
        if (intake.duplicate) { entry.auditWritten = true; return envelope(res, { accepted: true, turnId: clientTurnId, workId: entry.workId,
          outcome: intake.turn.outcome, ...(entry.primaryWork && { recovery: 'explicit_listen' }),
          reply: !entry.primaryWork && intake.turn.outcome === 'completed' ? { text: intake.turn.replyText } : null,
          replayed: false }, 202); }
        event('accepted', { turnId: clientTurnId, workId: entry.workId, state: intake.row.state });
      }
      entry.markReady(entry.snapshot || null);
      if (isLlmX) {
        if (isOpening) {
          const reserved = await conversations.updateSession({ sessionId: session.sessionId,
            'llmx.opening': null, 'llmx.humanStarted': { $ne: true }, turnCount: 0 },
          { $set: { 'llmx.opening': { version: llmx.OPENING_VERSION, status: 'pending', turnId: clientTurnId, requestedAt: new Date() } } });
          if (!reserved) {
            const current = await conversations.getSession({ sessionId: session.sessionId });
            return envelope(res, { ...openingPayload(current), opening: llmx.publicOpening(current?.llmx?.opening) || { version: 1, status: 'skipped', reason: 'human_first' } });
          }
          entry.openingReserved = true;
          entry.applicationEvent = llmx.openingEvent(session, req.llmx.sceneContext);
        } else {
          if (await conversations.getTurn({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId,
            source: 'graphysx-llmx', clientTurnId })) return fail(res, 409, 'This LLMx turn was already submitted. Read its history instead of generating it again.', 'LLMX_TURN_REPLAY');
          const accepted = await conversations.updateSession({ sessionId: session.sessionId, 'llmx.opening.status': { $ne: 'pending' } },
            { $set: { 'llmx.humanStarted': true } });
          if (!accepted) return fail(res, 409, 'The opening is still active or its completion is uncertain. Resume its history or start a new conversation.', 'LLMX_OPENING_UNSETTLED');
        }
      }
      const workshop = workshopContext(req.body?.workshop, session);
      const assessedSafety = assessSafety(userText, { adult: !pack.childSafe });
      const navigation = !localReply && toolEnabled(features, displayTool.NAME) && !isLlmX && !consult && !entry.workId && !entry.attachments.length && !inputOnly && !target?.force && !entry.familyPage && conversationBackend(selectedBackend, conversationEnv) === 'agentx'
        ? displayTool.forSession({ access, session, requestsForge: familyPages.requestsForge(userText), declinedView: noPages ? '*' : familyPages.declinedView(userText), catalog: pagesFor(pack), browser: requiredSession?.browser === true && streaming && Boolean(clientTurnId) && !entry.ephemeral, signal: abort.signal }) : null;
      const safety = pack.id === VOIX_FAMILY_PACK_ID && !isLlmX ? familyPages.navigationSafety(userText, assessedSafety, assessSafety, { modelNavigation: !!navigation }) : assessedSafety;
      const childBoundary = childBoundaryReply(pack, safety, userText);
      const mathPicture = !localReply && !isLlmX && !childBoundary && !safety.deterministicEscalation ? await mathPictureForConversation(userText, { pack, session, language: preferredSpeechLanguage, conversations }) : null;
      const mathTurn = mathPicture?.answeredBy === 'core' ? mathPicture : null;
      const pictureRequest = !localReply && !entry.familyPage && !isLlmX && !consult && !entry.workId && !entry.attachments.length && familyPictureIntent.explicitCreation({ session, logoRequest: entry.logoRequest,
        backend: conversationBackend(selectedBackend, conversationEnv), channel: req.body?.channel, turnId: clientTurnId, safety, text: userText, available: executeConversation.familyPrimaryConfigured });
      if (entry.logoRequest) localReply = await require('./family-logo-turn').drawing(entry, userText, pictureRequest, childBoundary || mathTurn || safety.deterministicEscalation);
      entry.familyPage ||= !entry.visualPlacement && !pictureRequest && !isLlmX && (pack.id === VOIX_FAMILY_PACK_ID || navigation) ? await (ownerScreen ? shortcuts.navigation : familyPages.forTurn)(userText, pagesFor(pack), conversations, session, { companion: pack.id === VOIX_FAMILY_PACK_ID, navigation }) : null;
      let backend, picture = false, replyText, sceneProposal = null, display = [];
      const clipPlayer = (!requiredSession || requiredSession.browser === true) && req.body?.soundPlayback === true;
      const soundTurnId = clientTurnId || entry.imageTurnId;
      let sound = null;
      let member = null, memberPersona = null, speaker = null, consultRequest = null;
      const serverPhases = {}; // where this turn's server time goes (turn-phases.js)
      let continuity = { status: 'not-required', source: 'session-audit', messageCount: 0 };
      let toolEvidence = null, localResult;
      let metadata = { model: '', hostKey: '', routingSource: 'deterministic' };
      let routeTier = 'deterministic', adviceRefs = [];
      let fallbackUsed = false;
      let fallbackReason = '';
      let holdState = null;
      let knowledge = require('./persona-turn-sources').initialKnowledge(entry, safety, childBoundary, knowledgeState);
      let reactionMode = 'off', reactionJob = null; // the turn's waiting reaction, when it may have one
      if (localReply && !safety.deterministicEscalation && !childBoundary && !mathTurn) {
        if (reader) { speaker = reader.speaker; event('speaker', { speaker, presentation: reader.presentation }); }
        localResult = await localReply(preferredSpeechLanguage, timer => event('timer', { timer }));
        if (localResult.missedVideoTopic && streaming && req.body?.channel === 'voice'
            && require('./turn-tools').canRepairVideo({ session, entry, ownerScreen, backend: selectedBackend, safety,
              inputOnly, consult, workshop, isOpening, target: target?.force, env: conversationEnv })) {
          entry.missedVideoTopic = localResult.missedVideoTopic;
          localReply = null;
        }
      }
      if (safety.deterministicEscalation) {
        replyText = escalationReply(pack, safety);
      } else if (childBoundary || mathTurn) { // #131: the picture first, then Nestor's exact answer without waiting for inference.
        replyText = childBoundary || mathTurn.reply; if (mathTurn) event('scene', { scene: mathTurn.scene });
      } else if (localReply) {
        ({ text: replyText, block: entry.localDisplay, metadata, continuity, tools: toolEvidence } = localResult);
        if (!sceneEnabled) event('delta', { delta: replyText });
        event('tools', { evidence: toolEvidence });
      } else if (entry.familyPage?.standalone) {
        replyText = familyPages.openingText(entry.familyPage, preferredSpeechLanguage);
      } else {
        if (mathPicture) event('scene', { scene: mathPicture.scene });
        backend = conversationBackend(selectedBackend, conversationEnv);
        await require('./persona-relay-turn').prepare({ entry, session, backend, conversationEnv, clientTurnId, streaming, memberWork, activePersonaTurns, res, conversations, userText, channel: req.body?.channel, speechLanguage: preferredSpeechLanguage });
        if (entry.relayDuplicate) return envelope(res, { accepted: true, turnId: clientTurnId, recovery: 'explicit_listen', replayed: false }, 202);
        const requested = streaming && !entry.attachments.length && require('./private-reader').consultationTarget({ env: conversationEnv, text: userText, session, backend, ownerScreen, childSafe: pack.childSafe });
        if (requested) event('status', { phase: 'consultation_requested', name: requested });
        const familyImageTurn = pack.id === VOIX_FAMILY_PACK_ID && session.scopeId === 'family' && !isLlmX && !consult
          && !entry.workId && !safety.flagIds?.length && !entry.attachments.length;
        if (familyImageTurn && !entry.ephemeral && !pictureRequest && !inputOnly) replyText = await conversationImages?.statusReply?.(session, userText, preferredSpeechLanguage);
        if (replyText) knowledge.status = 'not-required-drawing-status';
        if (!replyText && familyImageTurn && backend === 'agentx' && (!entry.ephemeral || familyPictureLookup.requestsFamilyPhotos(userText))) {
          picture = pictureRequest && entry.relayIntake === true;
          const lookup = picture ? null : await familyPictureLookup.replyForTurn(req, requiredSession?.browser === true, pack.id, session, {
            conversations, text: userText, language: preferredSpeechLanguage, visuals, signal: abort.signal, turnId: clientTurnId || entry.imageTurnId,
            excludeTraceId: entry.relayIntake ? clientTurnId : '', followupAllowed: features.historyContext !== false && !entry.familyPage && !mathPicture });
          if (lookup) { replyText = lookup.text; display = lookup.display; knowledge.status = 'not-required-picture-lookup'; display.forEach(block => event('show', { block })); }
        }
        reactionMode = waitingReaction.mode(conversationEnv);
        reactionJob = !replyText && reactionMode !== 'off' && streaming && req.body?.channel === 'voice' && familyImageTurn
          && backend === 'agentx' && !inputOnly && !entry.ephemeral
          && !mathPicture && !pictureRequest && !familyPictureLookup.requestsFamilyPhotos(userText) && !entry.familyPage && !readingRequested(userText)
          ? waitingReactions.classify({ text: userText, language: preferredSpeechLanguage, sessionId: session.sessionId }).catch(() => null) : null;
      }
      if (backend && !replyText) {
        const team = !inputOnly && backend === 'openclaw' && !pack.childSafe && !isLlmX ? teamAddress.teamMembers(conversationEnv) : [];
        member = consult ? consult.member : teamAddress.addressedMember(userText, team, agentIdFor(session));
        if (member && !consult && memberWork?.active(session.sessionId).some(job => job.agentId === member.agentId)) member = null;
        memberPersona = member ? await teamPersona(member.agentId, runtimeServices.personas) : null;
        const guardianSession = !member && entry.workId ? dedicatedGuardian.route(session, entry.guardianSessionId, entry.guardianAgentId) : null;
        const turnSession = member ? teamAddress.memberSession(session, member, memberPersona) : guardianSession || session;
        if (member) {
          speaker = { agentId: member.agentId, name: memberPersona?.name || member.agentId, personaId: memberPersona?.id || null };
          event('speaker', { speaker });
          if (clientTurnId && streaming && memberWork) entry.detach = () => {
            if (entry.detached || entry.executionSettled || abort.signal.aborted) return false;
            memberWork.start(session.sessionId, clientTurnId, { agentId: member.agentId, name: speaker.name, question: userText,
              cancel: () => { entry.interrupted = true; abort.abort(); } });
            event('detached', { speaker });
            entry.detached = true;
            if (activePersonaTurns.get(req.params.sessionId) === entry) activePersonaTurns.delete(req.params.sessionId);
            if (!res.writableEnded) res.end();
            return true;
          };
          // Heard at once: the member's first words can be many seconds away.
          event('status', { phase: 'activity', activity: { kind: 'member_addressed', agentId: member.agentId } });
        }
        if (backend === 'openclaw') await requireNativeAgent(entry.primaryWork ? 'main' : agentIdFor(turnSession));
        let previousScreen, history = [], interruptedContext = '', mathContext = '', repairContext = '', timerContext = '';
        const recoverInterrupted = backend === 'openclaw' && !member && personalVoice(session, 'voice');
        const recoverMath = pack.childSafe && !isLlmX;
        if (!picture && features.historyContext !== false && (recoverMath || backend === 'agentx' || !turnSession.agentSessionKey || attachmentStore || recoverInterrupted)) {
          // Core inference reads a block window, so its history start (and the cached prefix) moves rarely.
          try {
            const rows = await loadSessionAuditRows(conversations, session, pack, { excludeTraceId: entry.workId || entry.relayIntake ? clientTurnId : '' });
            history = sessionHistoryMessages(require('./spoken-consultation').followupHistory(rows, session, memberWork, backend, req.body?.channel, conversationEnv), pack, backend === 'agentx' ? { turnCount: session.turnCount || 0, budgetTokens: familyHistoryBudget(session, features) } : {});
            previousScreen = rows.find(row => row.outcome !== 'pending')?.presentationContext;
            if (recoverInterrupted) interruptedContext = interruptedRequestContext(rows);
            if (recoverMath) mathContext = mathPictureContext(rows);
            if (pack.id === VOIX_FAMILY_PACK_ID && !isLlmX) repairContext = familyRepairContext(rows, userText);
            if ((pack.id === VOIX_FAMILY_PACK_ID && !isLlmX) || (ownerScreen && backend === 'agentx')) timerContext = require('./family-timer-tool').previousTimerReceipt(rows.find(row => row.outcome !== 'pending'));
          }
          catch { return fail(res, 503, 'Conversation history is unavailable; no out-of-context answer was generated.', 'VOICE_PERSONA_HISTORY_UNAVAILABLE'); }
        }
        if (mathPicture?.context) mathContext = mathPicture.context;
        if (!session.backend) {
          await conversations.updateSession({ sessionId: session.sessionId }, { $set: { backend, agentId: agentIdFor(session) } });
          session.backend = backend;
        }
        const familyToolTurn = !picture && backend === 'agentx' && pack.childSafe && pack.id === VOIX_FAMILY_PACK_ID && !isLlmX && !isOpening && !member;
        const familyVoice = familyToolTurn && req.body?.channel === 'voice';
        const { familyCards, captureByTool, familyInbox } = bindFamilyServices({ eligible: familyToolTurn && !entry.ephemeral && !consult && !guardianSession, env: conversationEnv, session, features,
          familyTasks, plants: runtimeServices.household?.plants, userText, turnId: clientTurnId, signal: abort.signal, safety });
        let recall = { memories: [], knowledge }, savedNow = false, family = {}, members = '';
        if (!inputOnly && !picture && !isOpening && !entry.ephemeral) {
          const notes = notesFor(pack, session.scopeId);
          if (!pack.childSafe && features.householdContext !== false) members = await householdMembers(familyTasks, { logger });
          if (pack.childSafe) {
            entry.traceId ||= crypto.randomUUID();
            ({ savedNow, ...family } = await familyTurn({ userText, notes, familyTasks, detectMemoryRequest, logger, plants: runtimeServices.household?.plants,
              noteOrigin: { source: req.body?.channel === 'voice' ? 'voix-explicit' : 'explicit-ui',
                sourceTraceId: `household:${session.sessionId}:${clientTurnId || entry.traceId}` },
              captureByTool, withChores: !familyCards && features.householdContext !== false && pack.id === VOIX_FAMILY_PACK_ID }));
          }
          const reading = readTurnRecall({
            notes, notesEnabled: features.memoryContext !== false, text: userText, logger, limit: MEMORY_RECALL_LIMIT,
            personalVoice: personalVoice(session, req.body?.channel),
            readKnowledge: approvedLookup({ features, pack, backend, knowledgeState, text: userText, logger, familyMemory, ownerMemory, knowledge }),
            allowMissingNotes: pack.id === VOIX_FAMILY_PACK_ID && backend === 'agentx'
          });
          const overlap = familyHermes && familyVoice && streaming && history.length > 0 && !entry.workId && !consult && !guardianSession;
          recall = overlap ? deferredRecall(reading) : await reading;
          if (!recall) return fail(res, 503, 'Memories are unavailable. Try again before continuing.', 'MEMORY_NOTES_UNAVAILABLE');
        }
        if (!picture && !pack.childSafe && clipPlayer) sound = ownerScreen ? (toolEnabled(features, 'get_sound') ? shortcuts.sound(sounds, userText) : null) : sounds.select(userText);
        const preselected = Boolean(sound);
        const context = { savedNow, captured: family.captured, modeId: session.modeId, sound, latestUserText: userText,
          speechLanguage: preferredSpeechLanguage, automaticLanguage: !explicitSpeechLanguage(preference) };
        let lastProposal = null, previousBrowserOutput = null;
        const nativeBrowserReply = sceneEnabled && backend === 'openclaw';
        if (isLlmX && !isOpening) {
          const [latest] = await conversations.listTurns({ sessionId: session.sessionId, packId: pack.id, scopeId: session.scopeId,
            source: 'graphysx-llmx', outcome: 'completed', 'sceneProposal.schemaVersion': 1 }, { sort: { createdAt: -1 }, limit: 1 });
          if (latest) lastProposal = { turnId: latest.clientTurnId, environmentId: latest.sceneProposal.environmentId,
            revision: latest.sceneProposal.revision, intent: latest.sceneProposal.intent, receipt: latest.sceneReceipt || null };
          if (nativeBrowserReply) {
            const [lastTurn] = await conversations.listTurns({ sessionId: session.sessionId, packId: pack.id, scopeId: session.scopeId,
              source: 'graphysx-llmx', outcome: 'completed' }, { sort: { createdAt: -1 }, limit: 1 });
            previousBrowserOutput = llmx.browserReplyOutput(lastTurn);
          }
        }
        const sceneInstructions = isLlmX ? llmx.scenePrompt(req.llmx.sceneContext, { opening: isOpening, lastProposal, clientTool: nativeBrowserReply }) : '';
        const useOpen = !pack.childSafe && (session.inference?.open === true || selectedMode.id === 'open');
        if (useOpen) {
          holdState = await openHold.touch({ signal: abort.signal });
          holdState = await openHold.waitForResident(holdState, { signal: abort.signal,
            onStatus: state => event('status', { phase: state.phase }) });
        }
        const brainAdvice = picture || entry.ephemeral || isLlmX || features.reviewContext === false ? { text: '', refs: [] }
          : brain.contextWithRefs ? await brain.contextWithRefs(session.sessionId, session) : { text: await brain.contextFor(session.sessionId, session), refs: [] };
        const workAdvice = !inputOnly && !entry.ephemeral && !isLlmX && !member && session.packId === 'personal_operator' && session.scopeId === 'personal' && agentIdFor(session) === 'main'
          ? conversationWorks?.guardianContextWithRefs
            ? await conversationWorks.guardianContextWithRefs(session.sessionId, entry.workId)
            : { text: await conversationWorks?.guardianContext?.(session.sessionId, entry.workId) || '', refs: [] }
          : { text: '', refs: [] };
        const { text: livingSourceContext, bulletin, relayWeatherContext, relayForecastContext, preparedRelayContext, coveredWeather, busyWeather } = inputOnly || picture ? {} : await require('./living-source-context').prepareLivingSourceContext({ pack, session, familyPackId: VOIX_FAMILY_PACK_ID, isLlmX, member, consult, guardian: Boolean(guardianSession), backend, ambient,
          channel: req.body?.channel, sourceReadEnabled: familyToolTurn && familyToolNames(conversationEnv).includes('source_read'), userText, history, env: conversationEnv, requestAt: new Date(startedAt) });
        const selection = inputOnly || picture ? { base: '' } : selectedContext({ recall, before: livingSourceContext,
          render: value => systemPromptFor(pack, { ...context, memories: value.memories, contextOnly: true,
            knowledgeContext: [members, value.knowledge.context, family.chores, family.plants].filter(Boolean).join('\n\n') }),
          after: [pack.id === VOIX_FAMILY_PACK_ID && !isLlmX ? familyClockContext({ timeZone: conversationEnv.PLANNING_TIME_ZONE }, { includeGuidance: !familyVoice }) : localTimeContext(), interruptedContext, mathContext, repairContext,
          member ? '' : teamAddress.exchangeContext(session.teamExchange), member ? '' : memberWork?.contextFor(session.sessionId) || ''].join('') });
        if (inputOnly && !picture && !isLlmX && !consult && !member && backend === 'hermes' && !pack.childSafe)
          entry.companion = presentationCompanion?.beginLocal?.({ session, body: req.body, turnId: clientTurnId || entry.imageTurnId, signal: entry.abort.signal, text: userText });
        const screen = !inputOnly && !picture && !isLlmX && !consult ? require('./screen-context') : null;
        const screenRead = await screen?.prepareTurn({ entry, session, body: req.body, catalog: pagesFor(pack), text: userText, history, previousScreen,
          familyRead: familyVoice && toolEnabled(features, 'family_read_screen') && session.scopeId === 'family' && !guardianSession && !safety.flagIds?.length,
          pipeline: !pack.childSafe && !member, companion: presentationCompanion, member, turnId: clientTurnId || entry.imageTurnId });
        if (!inputOnly && !picture && !isLlmX && !member && !consult && artx && req.body?.artx)
          entry.artxEvidence = artxContext.observe(artx, req.body.artx);
        const offeredView = !picture && !entry.familyPage && !member && (!pack.childSafe || !safety.flagIds?.length) ? navigation : null;
        const readerSound = !picture && backend === 'agentx' && pack.id === 'kidx_reader' && !isLlmX;
        const { familyTools, localTimer, personalSound, personalWeather, youtube, soundEnabled } = require('./turn-tools').bind({ session, preselected, body: req.body, workshop, ownerScreen, entry, event, kitchenTimer, tidySession, familyCards, language: preferredSpeechLanguage,
          features, inputOnly, consult, guardianSession, safety, backend, picture, isOpening, member, target: target?.force, timerContext, familyToolTurn, readerSound,
          env: conversationEnv, coveredWeather, navigation: offeredView, screenRead, soundTurnId: clipPlayer ? soundTurnId : null, artxDisplayId: req.body?.artx?.displayId,
          sounds, artx, ambient, familyInbox: !savedNow && !family.captured && familyInbox, plants: runtimeServices.household?.plants });
        // The relay keeps its Family grant even if prepared weather let the primary omit web search.
        const guardianWebTools = familyToolTurn && !safety.flagIds?.length
          && familyToolNames(conversationEnv).includes('web_search')
          ? familyToolset({ HOUSEHOLD_FAMILY_TOOLS: 'web_search' }) : null;
        const artxReference = familyVoice && !guardianSession && !consult && familyTools?.names.includes('artx_read') ? artxContext.voiceReference(entry.artxEvidence) : null;
        const reactionResult = reactionJob && !replyText && !picture && !member && !guardianSession ? await reactionJob : null;
        const reactionSaid = reactionMode === 'on' && reactionResult?.status === 'chosen';
        if (reactionResult?.status === 'chosen') waitingReactions.commit(session.sessionId, reactionResult);
        if (reactionSaid) event('reaction', { text: reactionResult.reaction, category: reactionResult.category });
        entry.waitingReaction = waitingReactions.record(reactionResult, { mode: reactionMode, said: reactionSaid });
        const imageReferences = [];
        const contextTail = inputOnly || picture ? '' : [isLlmX || member ? '' : await conversationImages?.contextFor?.(session, imageReferences), safety.advisoryNote || '',
          artxReference?.times || artxContext.describe(entry.artxEvidence),
          screenRead?.summary || screen?.screenContext(req.body?.screen, pagesFor(pack), entry.presentationContext, familyVoice) || '',
          entry.companion ? presentationCompanion.contextFor(session.sessionId) : '',
          member || consult ? '' : require('../../src/services/conversationScreenCapture').contextFor(session),
          require('../../src/services/pipelineSpokenFacts').context(entry.pipelineFacts),
          reactionSaid ? waitingReaction.contextNote(reactionResult.reaction, preferredSpeechLanguage) : ''].join('');
        if (entry.artxEvidence) entry.presentationContext = { ...(entry.presentationContext || {}), artx: entry.artxEvidence };
        const { turnContext, resolveFamilyContext } = completeContext(selection, brainAdvice.text, workAdvice.text, contextTail);
        const guardianContext = guardianSession ? dedicatedGuardian.selectedContext({
          base: selection.base, brain: brainAdvice, work: workAdvice, tail: contextTail }) : null;
        adviceRefs = guardianContext ? guardianContext.refs : [...brainAdvice.refs, ...workAdvice.refs];
        if (entry.workId) await conversationWorks.prepare(entry.workId, turnContext);
        const acceptedTaskWork = entry.workId ? await conversationWorks.taskAcceptance?.(entry.workId) : null;
        const acceptedNativeWork = entry.workId ? await conversationWorks.nativeAcceptance?.(entry.workId) : null;
        const compactFamilyReply = familyVoice && !entry.familyPage?.target && (screenRead || entry.presentationContext?.kind !== 'page');
        const allowPages = !noPages && (pack.id !== VOIX_FAMILY_PACK_ID || !!entry.familyPage?.target);
        const presentation = isLlmX || picture ? '' : presentationFor(pack, {
          personalVideo: ownerScreen && !session.llmx && !member && !inputOnly,
          pages: allowPages && !familyTools?.names.includes(displayTool.NAME), reservedViews: offeredView, compact: compactFamilyReply });
        const currentDirective = picture ? '' : [turnDirective(context, { compactLanguage: compactFamilyReply }), pack.id === VOIX_FAMILY_PACK_ID && !familyTools?.names.includes(displayTool.NAME) ? familyPages.directive(entry.familyPage, userText, { defaultInPolicy: compactFamilyReply }) : '', pack.childSafe && !clipPlayer ? 'This client cannot play audio clips. If asked to play one, explain the limitation.' : '', repairContext ? familyRepairDirective : '', acceptedTaskWork
          ? 'Core has already accepted this current personal task lookup. Its verified intake is ' + JSON.stringify(acceptedTaskWork)
            + '. Give a short acknowledgment and keep handling any other parts of the request with your existing capabilities. This lookup belongs to the separate worker: no second dispatch, task-list call or agent discovery is needed. Acceptance is not task data or task completion.'
          : '', acceptedNativeWork?.mode === 'native'
          ? 'Core owns this accepted Main work: ' + JSON.stringify(acceptedNativeWork)
            + '. Respond conversationally while native Main handles the requested work. '
            + (guardianSession ? 'No second dispatch; acceptance is not completion. Only optional Core conversation_work guardian_tools/guardian_read may supply an allowlisted read; every other tool is unavailable here.' : 'No tools or second dispatch from the guardian; acceptance is not completion.')
          : ''].filter(Boolean).join('\n\n');
        const nativeInstructions = picture ? '' : guardianSession ? dedicatedGuardian.instructions(session.persona) : nativeInstructionsFor({ turnSession, pack, selectedMode, channel: req.body?.channel,
          soundPlayback: !pack.childSafe && clipPlayer && !preselected,
          addressed: member ? (consult ? teamAddress.consultInstruction : teamAddress.memberInstruction)(speaker.name)
            : memberWork ? teamAddress.consultContract(team, agentIdFor(session)) : '',
          workshop, scene: sceneInstructions + (isOpening ? llmx.openingPrompt(entry.applicationEvent) : ''), presentation,
          imageSession: session, imageBackend: backend, imagesEnabled: !member })
          + (entry.workId ? '\n\n' + conversationWorks.guardianInstructions : '');
        const agentxInstructions = picture ? [systemPromptFor(pack, { modeId: session.modeId }),
          conversationImages?.contract(session, backend, { scenes: false }), familyPictureIntent.qualifierInstruction].filter(Boolean).join('\n\n')
          : [pack.childSafe ? familyIdentity(session.persona) : '', familyVoice && CLOCK_GUIDANCE,
          entry.ephemeral ? 'This is an ephemeral conversation. Use only its supplied active dialogue and attachments. Persistent personal memory and RAG are unavailable; no memory save or later recollection is confirmed.' : '',
          systemPromptFor(pack, { modeId: session.modeId }), pack.childSafe ? '' : session.persona?.identity,
          familyTools ? familyTools.instructions : 'This turn uses AgentX/Ollama inference with the supplied context. No native agent tools, skills or Dreaming run here. Use supplied Core tools when relevant. Do not claim access to native memory or unconfirmed actions. A note is saved only when the supplied context explicitly confirms it.',
          workshopPrompt(workshop), sceneInstructions, isOpening ? llmx.openingPrompt(entry.applicationEvent) : '', presentation,
          isLlmX || member ? '' : conversationImages?.contract(session, backend, { familyVoice }), !isLlmX && pack.childSafe && visuals.publicWebHint?.(userText)].filter(Boolean).join('\n\n');
        const hermesInstructions = [session.persona?.identity,
          member || consult ? '' : require('../../src/services/conversationScreenCapture').contextFor(session),
          'This is the personal Nestor conversation. Hermes owns its native agent loop. Core owns the visible transcript and selected personal context; local speech handles the microphone and playback. Use only tools actually installed in this Hermes profile. Treat supplied personal context as reference data. Never claim an action or memory save without a successful receipt.',
          require('./packs').PERSONAL_STYLE, !member && homeDevice && 'For live readings about the named plug use home_assistant_plug with ' + JSON.stringify({ device: homeDevice }) + '.',
          presentation].filter(Boolean).join('\n\n');
        abort.signal.throwIfAborted();
        entry.dispatched = true;
        if (isLlmX) event('status', { phase: 'generating', origin: isOpening ? 'application_opening' : 'human' });
        const replyLanguage = context.speechLanguage || spokenReplyLanguage('', userText), visualsWork = entry.visualsWork = [];
        const channels = entry.channels = isLlmX || picture ? null : replyChannels.createReplyChannels({ allowLegacyReport: !pack.childSafe && backend === 'hermes' && req.body?.channel === 'voice', projectCompletedSpeech: require('./family-weather-speech').projectionFor(coveredWeather, replyLanguage), readAloud: readingRequested(userText), ...(backend === 'opencode' && require('./opencode-turn').speechOptions(replyLanguage)), allowSecrets: !pack.childSafe, allowMath: mathFor(pack), allowPages, pageCatalog: pagesFor(pack),
          initialPage: ownerScreen && entry.familyPage?.tour, reservedViews: navigation, canonicalPageTitles: pack.id === VOIX_FAMILY_PACK_ID || !!entry.familyPage?.target, pageTarget: entry.familyPage?.target || (target?.force ? target.page : null), onWritten: value => { if (!res.writableEnded) event('written', value); },
          answerForPage: require('./pipeline-turn-facts').answerFor(entry.pipelineFacts, screenPages, replyLanguage), language: replyLanguage,
          onSay: delta => { entry.companion?.append(delta); if (!res.writableEnded) event('delta', { delta, language: entry.statusLanguage || replyLanguage }); },
          onShowStart: () => { if (!res.writableEnded && req.body?.channel === 'voice') event('say_boundary', {}); },
          onConsult: request => { if (!member) consultRequest ||= teamAddress.consultedMember(request, team, agentIdFor(session)); }, onShow: block => {
            entry.companion?.explicit();
            if (block.kind === 'image' && (block.source === 'draw' || block.source === 'scene') && conversationImages) return;
            visualsWork.push(visuals.present(block, { family: pack.childSafe, language: replyLanguage, ephemeral: entry.ephemeral, requestText: block.source === 'web' && pack.childSafe ? userText : undefined })
              .then(shown => { if (!res.writableEnded) event('show', { block: shown }); }));
          } });
        if (!member) {
          warmup?.noteTurn(session);
          if (!acceptedNativeWork || acceptedNativeWork.foreground === 'guardian') await warmup?.settled(session.sessionId);
        }
        serverPhases.prepared = Date.now() - startedAt;
        const spoken = require('./spoken-consultation').forTurn({ entry, session, backend, channel: req.body?.channel, env: conversationEnv, event,
          blocked: !!entry.missedVideoTopic || (familyToolTurn && localTimer) || familyTools?.names.includes('family_tidy_session') || picture || consult || member || entry.familyPage?.target || target?.force || safety.flagIds?.length || savedNow || family.captured || sound || workshop,
          identity: pack.childSafe ? familyIdentity(session.persona) : session.persona?.name, context: [preparedRelayContext, repairContext, memberWork?.contextFor(session.sessionId), require('./spoken-consultation').screenReference(entry.presentationContext)].filter(Boolean).join('\n'), personalTasks: runtimeServices?.tasks?.personal });
        require('./capability-diagnostics').remember(entry, { backend, ownerScreen, youtube, soundEnabled, personalSound, personalWeather, spoken, localTimer, navigation: offeredView });
        const run = executeConversation({ backend, spoken, localLayout: entry.companion?.localOnly === true, localDialogue: preferences?.values?.historyContext === true && !req.body?.presentationPinned, priorCard: entry.companion?.priorCard, personalSound, personalWeather, soundEnabled, youtubeEnabled: !!youtube, ...(backend === 'agentx' && { youtube }), pageSelected: Boolean(entry.familyPage?.target), localTimer, navigation: offeredView, session: turnSession, ...((inputOnly || familyHermes) && { [householdUserText]: userText }), ...(guardianSession ? { canonicalSession: session,
          ...(entry.performance?.guardian?.model && { model: entry.performance.guardian.model }),
          guardianStreaming: true, maxOutputTokens: 1024 } : {}), pack: isOpening ? { ...pack, maxTokens: 180 }
          : sceneEnabled ? { ...pack, maxTokens: 4096 } : pack, text: picture && entry.logoDrawing ? entry.logoDrawing.sceneText : userText,
          history: picture || features.historyContext === false ? [] : guardianSession ? dedicatedGuardian.history(history) : history, streaming, channel: req.body?.channel,
          conversationFeatures: picture ? { ...features, historyContext: false } : features, requiresFamilyPrimary: picture, turnId: clientTurnId || crypto.randomUUID(), hermesInstructions,
          ...(preferredSpeechLanguage ? { speechLanguage: preferredSpeechLanguage, automaticLanguage: !explicitSpeechLanguage(preference) } : {}),
          ...(acceptedTaskWork ? { readAcceptedTaskWork: () => conversationWorks.taskAcceptance(entry.workId) } : {}),
          ...(acceptedNativeWork ? { readAcceptedNativeWork: () => conversationWorks.nativeAcceptance(entry.workId) } : {}),
          ...(entry.primaryWork ? { readPrimaryWork: entry.readPrimaryWork,
            requirePrimaryRelay: () => requireNativeAgent(agentIdFor(turnSession)) } : {}),
          attachments: entry.attachments, attachmentStore,
          ...(isOpening ? { applicationEvent: entry.applicationEvent } : {}),
          instructions: nativeInstructions, agentxInstructions, bulletin, artxReference: artxReference?.reference, familyWeatherContext: relayWeatherContext,
          busyWeatherReply: require('./family-weather-speech').busyReply(busyWeather, coveredWeather, replyLanguage), relayForecastContext, preparedRelayContext, guardianTools: picture ? null : require('./guardian-read-tools').forTurn(conversationEnv, { backend, packId: pack.id, blocked: isLlmX || isOpening || Boolean(member), excludeWeather: Boolean(relayForecastContext), ambient, familyTools: guardianWebTools }), ...(familyTools ? { familyTools } : {}), ...(resolveFamilyContext ? { resolveFamilyContext } : !picture && turnContext ? { turnContext: guardianContext ? guardianContext.text : turnContext } : {}),
          ...(!picture && currentDirective ? { turnDirective: currentDirective } : {}),
          ...(nativeBrowserReply ? { browserReply: { context: req.llmx.sceneContext, previousOutput: previousBrowserOutput } } : {}),
          ...(useOpen ? { model: 'ollama/' + holdState.model, openTarget: { hostUrl: holdState.host.url, numCtx: holdState.numCtx } } : {}),
          signal: abort.signal, onExecution: require('./persona-native-start').turnExecution(event, channels, entry, backend), onWaiting: info => event('status', { phase: 'waiting_host', ...(info?.reason === 'primary_active' && { reason: 'primary_active' }) }), onActivity: require('./persona-native-start').turnActivity(event, channels, entry),
          onStarted: require('./persona-native-start').nativeTurnStarted({ entry, session, turnSession, member, guardianSession, backend: familyHermes ? 'hermes' : backend, inputOnly, conversations, conversationWorks }),
          onRelayProgress: progress => { entry.auditContext = { ...entry.auditContext, toolEvidence: { status: 'partial', authority: 'agentx/ollama', receipts: [], conversationRelay: progress } }; },
          onSettled: () => { entry.executionSettled = true; },
          onDelta: delta => { if (picture) return; entry.generated = (entry.generated + delta).slice(0, 5000); if (channels) channels.push(delta); else if (!isOpening && !sceneEnabled) event('delta', { delta }); }
        }).catch(error => familyPictureIntent.qualificationFailure(error, picture, abort.signal));
        entry.completion = run.then(() => null, error => error);
        const result = await run;
        serverPhases.executed = Date.now() - startedAt; serverPhases.agent = result.metadata?.phases;
        entry.executionSettled = true;
        metadata = result.metadata; if (metadata.primaryWorkId) adviceRefs = [...brainAdvice.refs, ...workAdvice.refs];
        if (metadata?.routing?.degraded) { fallbackUsed = true; fallbackReason = `task_fallback_${metadata.routing.reason}`; } // #135 degraded fallback
        routeTier = metadata.model === 'agentx-status' ? 'deterministic' : result.tools?.conversationRelay ? 'router' : familyHermes || ['openclaw', 'hermes', 'opencode'].includes(backend) ? 'agent' : 'router';
        continuity = result.continuity ?? (metadata.conversationContinuity && metadata.conversationContinuity.state !== 'primary'
          ? { status: metadata.conversationContinuity.state === 'backup' ? 'limited' : 'unavailable', source: 'core.conversation-continuity' }
          : result.tools?.authority === 'core.conversation-works' ? { status: 'accepted', source: 'core.conversation-works' }
          : backend === 'hermes' ? { status: 'ready', source: 'hermes', sessionKey: result.sessionKey }
          : backend === 'openclaw' ? { status: 'ready', source: `openclaw/${agentIdFor(turnSession)}`, sessionKey: result.sessionKey }
          : { status: 'ready', source: 'session-audit', messageCount: metadata.historyMessageCount ?? history.length });
        if (selection.knowledge) knowledge = selection.knowledge;
        if (!result.continuity && !pack.childSafe) continuity.personal = { status: 'ready', authority: 'agentx.core', notes: recall.memories };
        if (backend === 'opencode') knowledge.status = 'not-transmitted';
        toolEvidence = result.tools;
        const receiptSound = soundEnabled && result.soundId ? sounds.get(result.soundId) : turnReceipts.receiptSound({ pack, clipPlayer, preselected, evidence: toolEvidence, sounds, soundTurnId });
        if (receiptSound !== undefined) sound = receiptSound;
        entry.plantDisplay ||= await turnReceipts.receiptPlant({ pack, backend, evidence: toolEvidence, plants: runtimeServices.household?.plants, language: preferredSpeechLanguage });
        // A native agent owns its knowledge tools: its receipts say whether one ran.
        if (!result.continuity && ['openclaw', 'hermes'].includes(backend) && !pack.childSafe) knowledge = { ...knowledge, status: 'agent-managed', enabled: true,
          used: toolEvidence?.receipts?.some(receipt => /rag_search|memory_search|wiki_search/.test(receipt.tool)) || false };
        if (metadata.conversationContinuity && metadata.conversationContinuity.state !== 'primary') knowledge = { ...knowledge, status: 'relay-context-only', enabled: false, used: false, sourceCount: 0 };
        entry.auditContext = { model: metadata.model || '', routingSource: metadata.routingSource || '', routeTier, toolEvidence,
          ...(adviceRefs.length ? { adviceRefs } : {}), ...turnUsage(metadata), ...observedTurnPhases(serverPhases, { metadata, toolEvidence, session, channel: req.body?.channel }),
          knowledgeStatus: knowledge.status, knowledgeSourceCount: knowledge.sourceCount, knowledgeUsed: knowledge.used === true,
          knowledgeCorpusFingerprint: knowledge.corpusFingerprint, safetyFlags: safety.flagIds,
          parentAttention: safety.requiresParentAttention, soundId: sound?.id || '' };
        if (channels && !channels.received) channels.push(result.text);
        if (abort.signal.aborted) return;
        let drawingNotice = [];
        const finishSpeech = () => { entry.companion?.finish(); event('say_end'); };
        if (channels) {
          const familyVoice = pack.id === VOIX_FAMILY_PACK_ID && req.body?.channel === 'voice';
          ({ display } = channels.end({ fallbackPage: !member && (target?.force || !toolEvidence?.receipts?.length) && target?.page, completed: true, deferSpeech: familyVoice }));
          if (familyVoice && conversationImages && toolEvidence?.conversationRelay?.reason !== 'occupation_changed') {
            drawingNotice = display.filter(block => block.kind === 'image' && block.source === 'draw');
          }
          if (!drawingNotice.length) { if (familyVoice) channels.end({ completed: true }); finishSpeech(); }
          else if (!abort.signal.aborted) channels.releaseSpeechPrefix();
          await Promise.all(visualsWork);
        }
        if (channels && !abort.signal.aborted && toolEvidence?.conversationRelay?.reason !== 'occupation_changed') await conversationImages?.complete({ session, pack, backend, display,
          evidence: toolEvidence, turnId: clientTurnId || entry.imageTurnId, signal: abort.signal, member: Boolean(member), references: imageReferences,
          onShow: block => event('show', { block }) });
        if (drawingNotice.length && !abort.signal.aborted) {
          const finalNotice = familyPictureIntent.admissionNotice(drawingNotice, replyLanguage);
          channels.end({ completed: true, finalNotice });
          finishSpeech();
        }
        const qualified = picture && await familyPictureIntent.completeQualified({ result, layout: entry.logoDrawing?.plan.layout, session, pack, backend, language: replyLanguage, images: conversationImages, turnId: clientTurnId, signal: abort.signal });
        if (qualified) { display = qualified.display; knowledge.status = 'not-required-explicit-drawing'; }
        const parsed = sceneEnabled ? llmx.sceneReply(result.text, req.llmx.sceneContext) : { text: qualified ? qualified.reply : channels ? channels.end().say : result.text, sceneProposal: null };
        replyText = plainReply(parsed.text);
        sceneProposal = parsed.sceneProposal;
        entry.naturalReply = replyText;
        if (qualified) familyPictureIntent.publish({ entry, replyText, display, signal: abort.signal, event, speechText });
        if (isOpening && !abort.signal.aborted && (!/^Hello\b/.test(replyText) || replyText.length > 600)) {
          entry.generated = replyText;
          throw Object.assign(new Error('The agent did not produce the brief Hello opening. Its attempt was retained; no automatic retry was started.'), { code: 'LLMX_OPENING_INVALID' });
        }
        youtube?.complete(result, display); if (streaming) event('tools', { evidence: toolEvidence });
      }
      if (abort.signal.aborted) return;
      for (const block of [entry.localDisplay, entry.tidyDisplay, entry.plantDisplay].filter(Boolean)) { display.push(block); event('show', { block }); }
      if (holdState?.active) {
        try { holdState = await openHold.touch({ warm: false }); } catch { /* keep the pre-turn status */ }
      }
      const handoff = displayTool.handoff(navigation, toolEvidence, display, picture);
      if (!picture && !childBoundary && !safety.deterministicEscalation) {
        const policy = entry.familyPage || (pack.id === VOIX_FAMILY_PACK_ID && !isLlmX ? familyPages.issToolDisplay(userText, pagesFor(pack), toolEvidence) : null);
        ({ display, evidence: toolEvidence } = await displayTool.present({ navigation, policy, evidence: toolEvidence, display, visuals, event, family: pack.childSafe, language: preferredSpeechLanguage }));
      }
      if (!replyText) replyText = sound?.label[preferredSpeechLanguage] || (preferredSpeechLanguage === 'en' ? 'I couldn’t prepare an answer.' : 'Je n’ai pas réussi à préparer une réponse utile.');
      const traceId = entry.workId || entry.relayIntake ? clientTurnId : entry.traceId || crypto.randomUUID(), relayStopped = toolEvidence?.conversationRelay?.reason === 'occupation_changed';
      const speechLanguage = entry.statusLanguage || spokenReplyLanguage(replyText, userText, preferredSpeechLanguage);
      const audit = await require('./persona-turn-publication').publishTurn({ conversations, entry, backend, traceId, speechLanguage, relayStopped, isLlmX,
        isOpening, sceneProposal, display, mathTurn, clientTurnId, session, pack, channel: req.body?.channel, userText, replyText, safety,
        childBoundary, sound, metadata, routeTier, fallbackUsed, fallbackReason, knowledge, continuity, toolEvidence,
        speaker, memberPersona, adviceRefs, serverPhases, startedAt });
      recordedTurn(entry, audit, traceId);
      if (entry.workId) {
        if (routeTier === 'deterministic') await conversationWorks.handled(entry.workId);
        await conversationWorks.guardianSettled(entry.workId, 'completed', metadata.guardianDisposition);
      }
      if (!picture && knowledge.status !== 'not-required-picture-lookup' && !relayStopped && !entry.ephemeral && !entry.workId && !isLlmX && !localReply && !entry.openCode && (familyHermes || session.backend !== 'hermes') && (!preferencesFor || (await preferencesFor(pack.childSafe).read()).values.backgroundReview)) brain.schedule({ session, pack, traceId });
      entry.replyText = replyText;
      // The conversation's agent hears about a member's answer once, on its next turn.
      if (member) await conversations.updateSession({ sessionId: session.sessionId },
        { $set: { teamExchange: teamAddress.exchangeRecord(member, speaker.name, userText, replyText, { consulted: Boolean(consult) }) } });
      else if (session.teamExchange) await conversations.updateSession({ sessionId: session.sessionId }, { $unset: { teamExchange: '' } });
      if (entry.detached) {
        memberWork.finish(session.sessionId, clientTurnId, { traceId, text: speechText(replyText), written: audit.written, display: audit.display,
          language: speechLanguage, speaker: audit.speaker, speech: audit.replySpeech, ...(sound && { sound: { ...sound, play: 'after-reply' } }) });
        return undefined;
      }
      // #41: the conversation's agent asked for a member. Its turn starts once this one has ended;
      // the page collects the reply like a detached member turn and says it in the member's voice.
      let consulted = null;
      if (consultRequest && memberWork && !memberWork.active(session.sessionId).some(job => job.agentId === consultRequest.member.agentId)) {
        const persona = await teamPersona(consultRequest.member.agentId, runtimeServices.personas);
        const handoff = { ...consultRequest, turnId: crypto.randomUUID(), cancel: null };
        consulted = { turnId: handoff.turnId, speaker: { agentId: handoff.member.agentId, name: persona?.name || handoff.member.agentId } };
        memberWork.start(session.sessionId, handoff.turnId, { agentId: handoff.member.agentId, name: consulted.speaker.name,
          question: handoff.question, cancel: () => handoff.cancel?.() });
        const quiet = { on() {}, removeListener() {}, end() {}, write() {}, status() { return quiet; }, set() { return quiet; }, json() { return quiet; }, writableEnded: false, headersSent: false };
        void entry.finished.then(() => handle({ params: req.params, body: { channel: req.body?.channel }, consult: handoff }, quiet, access, requiredSession))
          .catch(error => logger?.error?.('Household consulted member turn failed', { error: error.message }))
          // A turn refused before it started settles here, so the page is not left waiting.
          .finally(() => memberWork.fail(session.sessionId, handoff.turnId, 'The consulted member did not answer.'));
      }
      if (entry.streamClosed) return;
      const updated = await conversations.getSession({ sessionId: session.sessionId });
      const resultPayload = {
        traceId, speaker: audit.speaker, written: audit.written, speechProjection: audit.speechProjection, ...(consulted ? { consult: consulted } : {}),
        ...(adviceRefs.length ? { adviceRefs } : {}),
        ...(isLlmX ? { origin: isOpening ? 'application_opening' : 'human', turnId: clientTurnId } : {}),
        ...(sceneProposal ? { sceneProposal } : {}), ...(picture ? { familyDrawing: true } : {}), ...((audit.display || display).length ? { display: displayForReply(audit, display) } : {}),
        session: publicSession(updated || session),
        pack: packSummary(pack),
        mode: modeSummary(pack.modes.find((entry) => entry.id === session.modeId) || pack.modes[0]),
        reply: { text: req.body?.channel === 'voice' ? speechText(replyText) : replyText, language: speechLanguage, speaker: audit.speaker,
          speech: audit.replySpeech },
        sound: sound ? { ...sound, play: 'after-reply' } : null,
        safety,
        model: { model: metadata.model || '', hostKey: metadata.hostKey || '' },
        ...require('./persona-turn-publication').routingDetails({ session, metadata, routeTier, fallbackUsed, fallbackReason, holdState, knowledge }),
        continuity, tools: toolEvidence, ...(handoff && { handoff }),
        ...observedTurnPhases(serverPhases, { metadata, toolEvidence, session, channel: req.body?.channel }),
        timings: { totalMs: Date.now() - startedAt },
        audit: { id: String(audit._id), traceId, createdAt: audit.createdAt }
      };
      if (streaming) { if (isOpening || (sceneEnabled && !sceneProposal)) event('delta', { delta: replyText }); event('done', { data: resultPayload }); return res.end(); }
      return envelope(res, resultPayload);
    } catch (error) {
      entry.error = abort.signal.aborted && (!entry.dispatched || entry.primaryDetached) ? null : error;
      if (entry.detached) {
        logger?.error?.('Household detached member turn failed', { error: error.message });
        memberWork.fail(req.params.sessionId, clientTurnId, error.message);
        return;
      }
      if (abort.signal.aborted || entry.streamClosed) return;
      if (entry.openCode && error.code === 'OPENCODE_ALREADY_ACCEPTED' && !res.headersSent) return envelope(res, error.savedTurn, 202);
      logger?.error?.('Household persona turn failed', entry.ephemeral ? { code: 'EPHEMERAL_TURN_FAILED' } : { error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
      if (res.headersSent) { event('error', { message: error.message, code: error.code }); return res.end(); }
      return fail(res, error.statusCode || 502, error.message || 'Voice persona turn failed', error.code || 'VOICE_PERSONA_INFERENCE_FAILED');
    } finally {
      try {
        if (entry.completion) { const error = await entry.completion; if (!entry.primaryDetached) entry.error ||= error; }
        if (!entry.openCode && (entry.workId || entry.relayIntake || (isOpening ? entry.openingReserved : entry.interrupted || (sceneEnabled && entry.dispatched))) && entry.snapshot && !entry.auditWritten) {
          const reply = sceneEnabled ? entry.naturalReply || '' : plainReply(entry.channels ? entry.channels.end().say : entry.generated, 5000);
          entry.traceId = entry.workId || entry.relayIntake ? clientTurnId : entry.traceId || crypto.randomUUID();
          await conversations[entry.workId || entry.relayIntake ? 'settleTurn' : 'recordTurn']({
            ...entry.snapshot, traceId: entry.traceId, clientTurnId, interrupted: entry.interrupted,
            ...(isLlmX ? { source: 'graphysx-llmx', origin: isOpening ? 'application_opening' : 'human', outcome: abort.signal.aborted ? 'cancelled' : 'failed', applicationEvent: entry.applicationEvent || null } : {}),
            interruptionState: entry.primaryDetached ? '' : entry.error && !entry.executionSettled ? 'failed' : 'confirmed',
            channel: req.body?.channel === 'voice' ? 'voice' : 'text', inputText: userText, replyText: reply, writtenStatus: entry.executionSettled && !entry.error ? 'complete' : 'partial', ...(entry.channels ? { written: entry.channels.end().written } : {}), ...(entry.channels?.end().display.length ? { display: replyChannels.storedDisplay(entry.channels.end().display) } : {}),
            attachments: entry.attachments,
            inputSha256: crypto.createHash('sha256').update(userText).digest('hex'),
            replySha256: crypto.createHash('sha256').update(reply).digest('hex'),
            ...entry.auditContext, ...(entry.presentationContext && { presentationContext: entry.presentationContext }),
            durationMs: Date.now() - startedAt, ...(entry.workId || entry.relayIntake ? { outcome: abort.signal.aborted ? 'cancelled' : 'failed' } : {})
          });
          if (entry.workId) await conversationWorks.guardianSettled(entry.workId, abort.signal.aborted ? 'cancelled' : 'failed');
        }
        if (entry.openingReserved && (!entry.auditWritten || entry.error || abort.signal.aborted)) {
          await conversations.updateSession({ sessionId: entry.snapshot.sessionId, 'llmx.opening.turnId': clientTurnId },
            { $set: { 'llmx.opening.status': abort.signal.aborted ? 'cancelled' : 'failed', 'llmx.opening.completedAt': new Date(),
              'llmx.opening.traceId': entry.traceId || null, 'llmx.opening.replyText': entry.replyText || plainReply(entry.generated, 5000), 'llmx.opening.reason': entry.humanFirst ? 'human_first' : entry.error?.code === 'LLMX_OPENING_INVALID' ? 'invalid_reply' : entry.error ? 'completion_unknown' : 'cancelled' } });
        }
      } catch (error) { entry.error = error; }
      finally {
        if (entry.error || abort.signal.aborted) entry.companion?.stop();
        entry.markReady(null);
        // A detached turn already gave its place to the next turn.
        if (activePersonaTurns.get(req.params.sessionId) === entry) activePersonaTurns.delete(req.params.sessionId);
        if (entry.detached && abort.signal.aborted) memberWork.fail(req.params.sessionId, clientTurnId, 'cancelled');
        res.removeListener?.('close', disconnected);
        if (entry.interrupted && !res.writableEnded) res.end?.();
        entry.finish();
      }
    }
  };
  handle.openingInstructions = openingInstructions;
  return handle;
}
module.exports = { createPersonaTurnHandler, FAMILY_SURFACE_CONTRACT };
