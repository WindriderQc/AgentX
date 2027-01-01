'use strict';

const crypto = require('crypto');
const personaCatalog = require('./persona-catalog');
const { agentForPersona } = require('./persona-selection');
const { createNestorClient } = require('./personal-continuity');
const { createAgentClient, agentIdFor } = require('./conversation-agent');
const { inputCapabilities, browserSpeechFallback, configuredOpenClaw, configuredHermes, configuredOpenCode, conversationBackend, familyConversationBackend, createConversationExecutor } = require('./conversation-executor');
const llmx = require('./llmx-conversation');
const { visual: normalizeVisual, selections: voiceSelections } = require('./public/persona-presentation');
const path = require('path');
const { dadBriefing, dadDesk, morningReminderPreview, publicTask, sortedPersonalTasks } = require('./briefing');
const {
  calendarDayKey,
  cleanProfileId,
  familyChore,
  familyProfile,
  familyRoom,
  familyTimeZone,
  nextRoutineDue
} = require('../../src/domains/household/family');
const { registerFamilyRoutes } = require('./family-routes');
const { plainReply } = require('./reply-channels'), { createVisuals } = require('./visuals'), { createBrain } = require('./brain');
const { createMemberWork } = require('./member-work');
const { protectedSourcesLocalOnly, nativeInputOnly } = require('../../src/services/conversations/protectedSources');
const { createVoiceWarmup } = require('./voice-warmup');
const { registerSecretaryMcp } = require('./secretary-mcp');
const { secretaryMailControl } = require('./secretary-mail-routes');
const { householdActivation } = require('./readiness');
const { avatarModuleUrl, createScriptRelay } = require('./asset-relay');
const {
  detectSpeechLanguage,
  normalizeSpeechLanguage,
  speechProfile
} = require('./public/speech-language');
const deviceAcceptance = require('./device-acceptance');
const nestorKnowledge = require('./nestor-knowledge');
const soundLibrary = require('./sound-library');
const { openClawCrew } = require('./panel-status');
const { fetchWithTimeout } = require('./voix-client');
const { registerVoixRoutes } = require('./voix-routes');
const { registerNativeConsumers } = require('./native-consumers');
const { createPersonaTurnHandler } = require('./persona-turn');
const {
  createOpenLaneHold: createHostHold,
  HOUSEHOLD_OPEN_HOLD_IDLE_MS, HOUSEHOLD_OPEN_HOLD_OWNER, HOUSEHOLD_OPEN_HOLD_WAIT_TIMEOUT_MS
} = require('./open-lane-hold');
const {
  PERSONAL_OPERATOR_SURFACE_CONTRACT, PACKS,
  SAFETY_SUPPORT, packIdsSharingMemory, packById, packSummary, modeSummary,
  inferenceTargetForMode
} = require('./packs');
const {
  MEMORY_RECALL_LIMIT, MEMORY_BLOCK_MAX_CHARS, MEMORY_CONTRACT, detectMemoryRequest, memoryBlock,
  replyLanguageDirective, spokenReplyLanguage, systemPromptFor, assessSafety, escalationReply,
  childBoundaryReply
} = require('./persona-prompt');
const { forgetMemoryStatement, normalizeVoixTranscriptionMultipart } = require('./voice-requests');
const {
  createModels, publicSession, publicAudit, sessionHistoryMessages, loadSessionAuditRows
} = require('./persona-records');
const {
  cachedProjectedJson, hermesCrew, fleetSummary
} = require('./panel-sources');
const { registerPanelRoutes } = require('./panel-routes');
const { registerSecretaryRoutes } = require('./secretary-routes');
const { registerDeviceAcceptanceRoutes } = require('./device-routes');
const { createBrowserSessionControls } = require('./browser-session-controls');

const CORE_SELF_URL = () => String(process.env.CORE_INTERNAL_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '');
const VOIX_FAMILY_PACK_ID = 'kidx_nestor';
const VOIX_FAMILY_MODE_ID = 'family';
const VOIX_FAMILY_SCOPE_ID = 'family';
const HOUSEHOLD_CONSUMER_CONTRACT = 'household-runtime-v1';
const EXTENSION_CAPABILITIES = Object.freeze([
  'household-panel',
  'reader',
  'secretary',
  'voice-personas',
  'llmx-conversation',
  'voice-transport',
  'ecosystem-crew',
  'kids-room',
  'kids-sound-library',
  'family-launch',
  'dad-desk',
  'dad-nestor',
  'kids-learning-companion',
  'nestor-secretary-tools',
  'gmail-action-intake',
  'curated-knowledge',
  'physical-device-acceptance'
]);

function envelope(res, data, status = 200) {
  return res.status(status).json({ ok: true, status: 'success', data });
}

function fail(res, status, message, code = 'HOUSEHOLD_ERROR', details) {
  const body = { ok: false, status: 'error', message, code };
  if (details) body.details = details;
  return res.status(status).json(body);
}

function cleanText(value, max = 4000) {
  return String(value || '').trim().slice(0, max);
}

function secureTokenEqual(actual, expected) {
  const left = Buffer.from(String(actual || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

function bearerToken(req) {
  const header = String(req.get?.('authorization') || req.headers?.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function cleanScope(value, fallback = 'default') {
  return cleanText(value || fallback, 64).toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

// Open runs the principal's Abliterated choice, stored by the Nerve Center.
const principalChoices = () => require('../../src/services/principalModelChoices');

// The open-lane hold targets the personal operator's Open mode.
function createOpenLaneHold(options = {}) {
  const pack = PACKS.find((entry) => entry.id === 'personal_operator');
  const mode = pack?.modes.find((entry) => entry.id === 'open');
  const abliteratedModel = options.abliteratedModel || (() => principalChoices().requireAbliteratedModel());
  return createHostHold({ ...options, resolveTarget: async env => {
    const target = inferenceTargetForMode(pack, mode, env, null, await abliteratedModel());
    const snapshot = await options.runtimeServices?.routing?.getEffectiveSnapshot({ includeCatalog: false });
    const daily = snapshot?.tasks?.daily_operator;
    if (daily?.hostUrl !== target.hostUrl || !(daily?.contextSize > 0)) {
      throw Object.assign(new Error('Open needs the principal route and its configured context.'), {
        statusCode: 409, code: 'OPEN_CONTEXT_UNAVAILABLE'
      });
    }
    return { ...target, numCtx: daily.contextSize };
  } });
}

function register(api) {
  if (!api || api.contractVersion !== 2) {
    throw new Error('agentx-household requires AgentX trusted-extension contract v2');
  }
  const { app, express, mongoose, standardJsonParser, runtimeServices, extensionRoot, logger } = api;
  // First: a device pinned to the family profile reaches only family pages and APIs (#826).
  const { ownerUnlock } = require('./family-device').register({ app, mongoose, standardJsonParser, envelope, fail, logger });
  const models = createModels(mongoose);
  const conversations = require('./turn-attribution').attributedConversations(
    require('../../src/services/conversations/ephemeralSessions').withEphemeralSessions(runtimeServices.conversations.forSurface('household')));
  const memberWork = createMemberWork({ conversations, soundFor: id => sounds.get(id) });
  const personalTasks = runtimeServices.tasks.personal;
  const familyTasks = runtimeServices.tasks.family;
  const ownerMemory = runtimeServices.memory.forAudience('owner');
  const familyMemory = runtimeServices.memory.forAudience('household');
  const notesFor = (pack, scopeId) => runtimeServices.memory.notes.forSpace({
    audience: pack.childSafe ? 'household' : 'owner', scopeId,
    packIds: packIdsSharingMemory(pack)
  });
  const nestorClient = app.locals?.agentxNestorContinuity || createNestorClient();
  const conversationEnv = app.locals?.agentxConversationEnv || process.env;
  const preferenceStore = runtimeServices.conversationPreferences;
  const familyToolSwitches = require('./family-tools').familyToolFields(conversationEnv);
  const preferencesFor = family => {
    const surface = family ? 'family' : 'nestor', defaults = require('../../src/services/conversationPreferences/catalog').defaultsFor(surface, conversationEnv);
    return preferenceStore ? preferenceStore.forOwner({ ownerId: 'default', surface, defaults, switches: family ? familyToolSwitches : [] }) : { read: async () => ({ revision: 0, values: defaults }) };
  };
  const agentClient = app.locals?.agentxNestorAgent || createAgentClient({ env: conversationEnv, continuity: nestorClient });
  const recapService = require('../../src/services/conversationRecapService');
  const personalRecaps = runtimeServices.conversationRecaps.forSession({
    surface: 'household', packId: 'personal_operator', scopeId: 'personal'
  });
  const ambient = require('./family-ambient').createFamilyAmbient({ paintings: require('./family-paintings').createFamilyPaintings() });
  const artx = require('../../src/services/artxService').configureArtx(require('../../src/services/artxService').createArtxService({ ambient,
    decide: require('../../src/services/artxDecision').createArtxDecision({ inference: runtimeServices.inference, consumerContract: HOUSEHOLD_CONSUMER_CONTRACT,
      taskType: require('./conversation-executor').voiceTask(conversationEnv) }),
    householdActive: () => require('../../src/services/interactivePriorityService').householdTurnActive() }));
  const retired = () => !configuredOpenClaw(conversationEnv);
  const requireNativeAgent = async id => {
    if (retired()) throw Object.assign(new Error('OpenClaw is unavailable. Start a new conversation with a configured engine.'),
      { statusCode: 409, code: 'HOUSEHOLD_ENGINE_UNAVAILABLE' });
    if (id === 'main') return;
    const { agents } = await nestorClient({ operation: 'agents' });
    if (!agents?.some(agent => agent.id === id)) throw Object.assign(new Error('Choose an existing OpenClaw agent.'), { statusCode: 400 });
  };
  const bridgeProjection = async (method, projector, fallback, options = {}) => {
    const evidence = app.locals?.aioOpsRuntimeEvidence; // bridges register after this surface
    if (evidence?.contractVersion !== 1 || typeof evidence?.[method] !== 'function') {
      return { ...fallback, error: 'AIOps in-process runtime evidence is unavailable' };
    }
    const startedAt = Date.now();
    try { return { ...projector(await evidence[method](options)), latencyMs: Date.now() - startedAt }; }
    catch (error) { return { ...fallback, latencyMs: Date.now() - startedAt, error: error.message }; }
  };
  // Resolved per request: the runtime-bridges extension publishes it at registration.
  const secretaryMail = () => secretaryMailControl(app);
  const knowledgeState = nestorKnowledge.loadFailClosed(undefined, logger);
  const openHold = createOpenLaneHold({ runtimeServices, logger });
  // The existing OpenClaw Ollama proxy consumes this same private model policy.
  // Household owns the Open choice/hold; the proxy still owns model transport.
  app.locals.aioOpsConversationTarget = async model => {
    const abliterated = (await principalChoices().getChoices()).abliterated;
    if (!abliterated || model !== abliterated) return null;
    const pack = packById('personal_operator');
    const target = inferenceTargetForMode(pack, pack.modes.find(mode => mode.id === 'open'), process.env, null, abliterated);
    if (model !== target?.model) return null;
    const state = await openHold.status();
    if (!state.active) return null;
    return { ...target, numCtx: state.numCtx, contextSize: state.numCtx,
      inferenceContract: { capabilities: { tools: { supported: true }, thinking: { supported: true } } } };
  };
  let catalogReady;
  const ensureCatalog = () => {
    if (!runtimeServices.personas) throw Object.assign(new Error('The shared persona catalog needs the Product release.'), { statusCode: 503 });
    if (!catalogReady) catalogReady = runtimeServices.personas.publish('agentx-household', personaCatalog.generatedPersonas())
      .catch(error => { catalogReady = null; throw error; });
    return catalogReady;
  };
  const publicRoot = path.join(extensionRoot, 'public');
  const maintenanceSpeech = require('./maintenance-speech').maintenanceSpeech(path.join(publicRoot, 'sounds'));
  const personas = express.Router();
  const screenPages = require('./screen-services').registerScreenServices({ app, router: personas, env: conversationEnv, logger, envelope });
  const executeConversation = createConversationExecutor({ agentClient, conversations, routing: runtimeServices.routing, inference: runtimeServices.inference, consumerContract: HOUSEHOLD_CONSUMER_CONTRACT, env: conversationEnv, personalRecaps, screenPages });
  require('./experiment-review').registerExperimentReview({ app, screenPages });
  personas.post('/family/inference/v1/chat/completions', executeConversation.familyInference);
  require('./calendar-routes').registerCalendarRoutes({ app, env: conversationEnv });
  require('./home-assistant-routes').registerHomeAssistantRoutes({ app, screenPages, env: conversationEnv });
  require('./document-candidate-routes').registerDocumentCandidateRoutes({ app, jsonParser: standardJsonParser, knowledgeState });
  // Resolved once at registration: the pack is read-only in the container, and
  // a clip that is not on disk is never advertised nor selected.
  const sounds = soundLibrary.createSoundLibrary({ soundsDir: path.join(publicRoot, 'sounds'), logger }), visuals = createVisuals({ logger }), brain = createBrain({ inference: runtimeServices.inference, conversations, consumerContract: HOUSEHOLD_CONSUMER_CONTRACT, logger,
    preferencesFor: family => preferencesFor(family).read(),
    loadTurns: async session => {
      if (session.packId === 'personal_operator' && session.scopeId === 'personal') {
        if (conversationWorks) {
          const context = await conversationWorks.conversationContext(session.sessionId);
          return context.turns.map(turn => ({ ...turn, traceId: turn.turnId }));
        }
        return conversations.readTurns({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId });
      }
      const rows = await loadSessionAuditRows(conversations, session, { historyTurns: 12 });
      return rows.slice().reverse().map(publicAudit);
    } });


  for (const name of ['browser-conversation', 'speech-language', 'playback-hold', 'voice-capture', 'voice-capture-worklet']) {
    app.get(`/assets/household/${name}.js`, (_req, res) => res.sendFile(path.join(__dirname, '../../public/js/voice', `${name}.js`)));
  }
  app.use('/assets/household', express.static(publicRoot, { fallthrough: false, maxAge: '5m' }));
  app.get('/device-check', (_req, res) => res.redirect(302, '/voice-lab/devices'));
  // Life Atlas: the owner's timeline and souvenir editor, a static page over
  // /api/secretary. Family-pinned devices are refused like every owner page.
  app.get('/atlas', (req, res, next) => {
    const [pathname, query] = String(req.originalUrl).split('?');
    return pathname === '/atlas' ? res.redirect(301, `/atlas/${query ? `?${query}` : ''}`) : next();
  });
  app.use('/atlas', express.static(path.join(publicRoot, 'atlas'), { index: 'index.html', maxAge: '5m', fallthrough: false }));
  app.get('/voice-personas/debug', (_req, res) => res.redirect(302, '/voice-lab/personas'));
  app.get('/dad/nestor', (_req, res) => res.redirect(302, '/voice'));
  require('./kids-tasks-page').registerKidsTasksPage(app);
  require('./artx-lab').registerArtxLab(app);
  app.get([
    '/panel', '/panel/shopping', '/dad', '/dad/day', '/dad/memories', '/dad/history', '/dad/people', '/dad/family', '/dad/family/plants', '/voice-lab', '/voice-lab/devices', '/voice-lab/personas', '/kids', '/kids/sounds', '/kids/plants', '/lecture', '/lecture/parents', '/lecture/parents.html',
    '/voice', '/voice.html', '/voix', '/voice-personas', '/voice-personas.html'
  ], require('../../src/ui/productShell').householdPage(app, path.join(publicRoot, 'index.html')));
  app.get('/api/household/avatar/llmx-face.js', createScriptRelay({ resolveUrl: avatarModuleUrl, fetchWithTimeout,
    unavailable: (res, error) => fail(res, error.status || 503, error.message, error.code || 'AVATAR_UNAVAILABLE') }));
  require('./llmx-page').register({ app, env: conversationEnv, fetchWithTimeout });
  registerVoixRoutes(app, { express, standardJsonParser, envelope, fail, cleanText, normalizeVoixTranscriptionMultipart, logger,
    interceptTranscript: (req, result) => ownerUnlock.intercept(req, result, { tokenHash: req.familyDevice?.tokenHash }) });

  personas.use(standardJsonParser);
  personas.get('/private/opencode-models', async (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!configuredOpenCode(conversationEnv) || protectedSourcesLocalOnly(conversationEnv)) return fail(res, 503, 'OpenCode indisponible.');
    try { return envelope(res, await executeConversation.openCodeCatalog(AbortSignal.timeout(5000))); }
    catch (error) { return fail(res, 503, error.message, 'OPENCODE_CATALOG_UNAVAILABLE'); }
  });
  personas.get('/private/hermes-profile', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { return envelope(res, await executeConversation.personalModelProfile(AbortSignal.timeout(5000))); }
    catch { return fail(res, 503, 'Le profil Hermes est indisponible.', 'HERMES_PROFILE_UNAVAILABLE'); }
  });
  personas.get('/private/agents', async (_req, res) => {
    try { const catalog = !protectedSourcesLocalOnly(conversationEnv) && configuredOpenClaw(conversationEnv) ? await nestorClient({ operation: 'agents' }) : { agents: [] };
      res.set('Cache-Control', 'no-store');
      return envelope(res, { ...catalog, agents: catalog.agents.filter(agent => !agent.internal),
        readers: require('./private-reader').readerPersonas(conversationEnv) }); }
    catch { return fail(res, 503, 'OpenClaw agents are unavailable.', 'CONVERSATION_AGENTS_UNAVAILABLE'); }
  });
  personas.get('/catalog', async (_req, res) => {
    try {
      await ensureCatalog();
      const localOnly = protectedSourcesLocalOnly(conversationEnv);
      return envelope(res, { personas: (await runtimeServices.personas.list()).map(personaCatalog.snapshot), runtime: {
        localSpokenDialogue: Boolean(conversationEnv.HOUSEHOLD_SPOKEN_HOST && conversationEnv.HOUSEHOLD_THINKER_HOST),
        defaultLanguage: require('./conversation-language').defaultLanguage(), openClawVoiceWarmup: warmup.enabled() && !nativeInputOnly('openclaw', conversationEnv),
        inputCapabilities: inputCapabilities(conversationEnv), protectedSourcesLocalOnly: localOnly, nativeExplicitInputOnly: nativeInputOnly('hermes', conversationEnv),
        familyDefaultBackend: localOnly ? 'agentx' : familyConversationBackend(conversationEnv),
        defaultBackend: conversationBackend(localOnly ? null : conversationEnv.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND, conversationEnv),
        openclawConfigured: configuredOpenClaw(conversationEnv), hermesConfigured: configuredHermes(conversationEnv), opencodeConfigured: configuredOpenCode(conversationEnv),
        browserSpeechFallback: browserSpeechFallback(conversationEnv), maintenanceSpeech } });
    }
    catch (error) { return fail(res, error.statusCode || 503, error.message); }
  });
  personas.get('/catalog/:name', async (req, res) => {
    try { await ensureCatalog(); return envelope(res, { persona: personaCatalog.snapshot(await runtimeServices.personas.resolve(req.params.name, req.query.version)) }); }
    catch (error) { return fail(res, error.statusCode || 503, error.message); }
  });
  personas.get('/packs', (_req, res) => envelope(res, {
    defaultPackId: 'personal_operator',
    packs: PACKS.map(packSummary)
  }));
  personas.get('/knowledge/status', (_req, res) => envelope(res, {
    knowledge: knowledgeState.status
  }));
  // Dad's Open session hold: selecting Open acquires it (and starts loading
  // the model on inference-host), the page polls it to show loading/resident, and
  // leaving Open releases it. Core enforces the hold; this is only the door.
  const openHoldRoute = (operation) => async (req, res) => {
    try {
      return envelope(res, { hold: await openHold.browser(operation, req.query) });
    } catch (error) {
      return fail(
        res,
        error.statusCode || 503,
        error.message || 'Open session hold is unavailable',
        error.code || 'VOICE_PERSONA_OPEN_HOLD_UNAVAILABLE'
      );
    }
  };
  personas.get('/private/open/hold', openHoldRoute('status'));
  personas.post('/private/open/hold', openHoldRoute('acquire'));
  personas.delete('/private/open/hold', openHoldRoute('release'));
  // Open to the child surfaces on purpose: the clips are already served as
  // static assets, and the Kids Room shows what it can play.
  personas.get('/sounds', (_req, res) => envelope(res, {
    sounds: sounds.sounds,
    status: sounds.status
  }));
  personas.get('/packs/:packId', (req, res) => {
    const pack = packById(req.params.packId);
    if (!pack) return fail(res, 404, 'Unknown voice persona pack', 'VOICE_PERSONA_PACK_NOT_FOUND');
    return envelope(res, { pack: packSummary(pack), mode: modeSummary(pack.modes[0]) });
  });
  const createPersonaSession = (access, consumer = null) => async (req, res) => {
    try {
      const pack = packById(req.body?.packId || 'personal_operator');
      if (!pack) return fail(res, 404, 'Unknown voice persona pack', 'VOICE_PERSONA_PACK_NOT_FOUND');
      if (access === 'child' && !pack.childSafe) {
        return fail(res, 403, 'Private persona sessions require the guarded private route', 'VOICE_PERSONA_PRIVATE_ROUTE_REQUIRED');
      }
      if (access === 'private' && pack.childSafe) {
        return fail(res, 400, 'Child-safe persona sessions use the public child route', 'VOICE_PERSONA_CHILD_ROUTE_REQUIRED');
      }
      const requestedMode = pack.modes.find((entry) => entry.id === req.body?.modeId) || pack.modes[0];
      const scopeId = access === 'private' ? 'personal' : cleanScope(req.body?.scopeId, pack.defaultScopeId);
      const backend = require('./family-hermes').selectBackend({ req, env: conversationEnv, pack, scopeId, consumer,
        access, lane: familyConversationBackend(conversationEnv), choose: conversationBackend });
      if (backend === 'opencode' && (pack.childSafe || consumer || pack.id !== 'personal_operator')) {
        throw Object.assign(new Error('OpenCode is available only in personal conversations.'), { statusCode: 403 });
      }

      const openCodeModel = backend === 'opencode' ? require('../../src/services/conversations/opencodeModels').selectModel(conversationEnv, req.body?.openCodeModel) : null;
      const open = backend !== 'opencode' && backend !== 'hermes' && access === 'private' && (req.body?.inference?.open === true || requestedMode.id === 'open');
      if (backend === 'hermes' && requestedMode.id === 'open') throw Object.assign(new Error('Choose the personal mode for Hermes.'), { statusCode: 400 });
      const mode = requestedMode;
      const privacy = access === 'private' && !consumer ? require('./ephemeral-policy').privacyForNew(req.body, open) : { ephemeral: false };
      let persona = null;
      if (runtimeServices.personas && (access === 'private' || req.body?.personaId)) {
        await ensureCatalog();
        if (pack.childSafe) agentForPersona({ id: req.body?.personaId }, { family: true });
        persona = personaCatalog.snapshot(await runtimeServices.personas.resolve(pack.childSafe ? 'nestor' : req.body?.personaId || 'nestor', req.body?.personaVersion));
      } else if (req.body?.personaId) throw Object.assign(new Error('Shared persona catalog unavailable'), { statusCode: 503 });
      const agentId = agentForPersona(persona, { agentId: req.body?.agentId, family: pack.childSafe });
      if (backend === 'openclaw') await requireNativeAgent(agentId);
      const presentation = req.body?.voice?.presentation;
      if (presentation && !['masculine', 'feminine'].includes(presentation)) throw Object.assign(new Error('Invalid voice presentation'), { statusCode: 400 });
      const language = req.body?.language || 'auto';
      if (!['auto', 'en', 'fr'].includes(language)) throw Object.assign(new Error('Invalid voice language'), { statusCode: 400 });
      const session = await conversations.createSession({
        sessionId: crypto.randomUUID(),
        packId: pack.id,
        modeId: mode.id,
        ...(persona ? { persona, inference: { open }, voice: { language, ...(Object.keys(voiceSelections(req.body?.voice?.selections)).length ? { selections: voiceSelections(req.body.voice.selections) } : {}), ...(presentation ? { presentation } : {}) }, visual: normalizeVisual(req.body?.visual) } : {}),
        scopeId,
        agentId, backend, ...(openCodeModel && { openCodeModel }),
        ...privacy,
        ...(consumer === 'llmx' ? { llmx: { schemaVersion: 1, humanStarted: false, opening: null } } : {}),
        label: cleanText(req.body?.label, 120)
      });
      return envelope(res, { session: publicSession(session), pack: packSummary(pack), mode: modeSummary(mode) }, 201);
    } catch (error) {
      logger?.error?.('Household session creation failed', req.body?.ephemeral || req.body?.inference?.open || req.body?.modeId === 'open'
        ? { code: 'EPHEMERAL_SESSION_CREATE_FAILED' } : { error: error.message });
      return fail(res, error.statusCode || 500, error.message || 'Unable to create voice session', error.code || 'VOICE_PERSONA_SESSION_CREATE_FAILED');
    }
  };
  const createNativeFamilySession = async (req, res) => {
    if (
      cleanText(req.body?.packId, 64) !== VOIX_FAMILY_PACK_ID
      || cleanText(req.body?.modeId, 64) !== VOIX_FAMILY_MODE_ID
      || cleanText(req.body?.scopeId, 120) !== VOIX_FAMILY_SCOPE_ID
    ) {
      return fail(
        res,
        400,
        'Native Family voice requires the exact kidx_nestor/family/family contract',
        'VOIX_FAMILY_CONTRACT_REQUIRED'
      );
    }
    return createPersonaSession('child')(req, res);
  };
  personas.post('/sessions', createPersonaSession('child'));
  personas.post('/private/sessions', createPersonaSession('private'));
  personas.post('/family/sessions', createNativeFamilySession);
  // The personal surface edits Core notes regardless of the harness.
  personas.post('/private/notes', async (req, res) => {
    const { operation, id, text, kind, includeHistory } = req.body || {};
    if (!['list', 'remember', 'forget'].includes(operation)) return fail(res, 400, 'Invalid note operation', 'NESTOR_NOTE_INVALID');
    if ((id !== undefined || operation === 'forget') && !/^[a-f0-9]{24}$/.test(id || '')) return fail(res, 400, 'Choose an existing note', 'NESTOR_NOTE_INVALID');
    if (operation === 'remember' && (typeof text !== 'string' || !text.trim() || text.length > 2000)) return fail(res, 400, 'A note must contain 1-2000 characters', 'NESTOR_NOTE_INVALID');
    try { return envelope(res, await runtimeServices.memory.notes.operatePersonal({ operation, id, text, kind, includeHistory })); }
    catch (error) { return fail(res, error.statusCode || 503,
      error.statusCode ? error.message : 'Personal notes are unavailable. Refresh before retrying a change.',
      error.code || 'NESTOR_CONTINUITY_UNAVAILABLE'); }
  });
  const activePersonaTurns = new Map();
  require('./ephemeral-policy').registerPrivacyRoutes(personas, { conversations, activePersonaTurns, envelope, fail });
  // The owner's own screen-command words, beside the other Mongo-backed conversation settings.
  if (preferenceStore) require('./screen-command-phrases').register(personas, {
    service: require('./screen-command-phrases').createScreenCommandPhrases(), envelope, fail });
  if (preferenceStore) require('../../src/services/conversationPreferences/routes').registerPreferenceRoutes(personas, {
    base: '/preferences', serviceFor: req => {
      if (req.query.space && !['nestor', 'family'].includes(req.query.space)) throw Object.assign(new Error('Choose Nestor or Family.'), { statusCode: 400 });
      return preferencesFor(req.query.space === 'family');
    }, onSaved: req => brain.reconfigure(req.query.space === 'family')
  });
  require('../../src/services/conversations/recapRoutes').registerRecapRoutes(personas, {
    base: '/private/sessions', serviceFor: () => personalRecaps,
    generate: recapService.localRecapGenerator(runtimeServices.inference, HOUSEHOLD_CONSUMER_CONTRACT),
    allowDraft: async () => (await preferencesFor(false).read()).values.recapDraft,
    busy: req => activePersonaTurns.has(req.params.id)
  });
  require('./session-persona').registerSessionPersonaRoutes(personas, { conversations, personas: runtimeServices.personas,
    ensureCatalog, activePersonaTurns, envelope, fail });
  const openingPayload = (session, active = false) => {
    const opening = llmx.publicOpening(session?.llmx?.opening, active);
    const language = spokenReplyLanguage(opening?.replyText || '', session?.voice?.language === 'en' ? 'Hello' : 'Bonjour');
    return { opening, replayed: false, ...(opening?.status === 'completed' && opening.replyText ? {
      reply: { text: opening.replyText, language, speech: personaCatalog.speechFor(session.persona, language, session.voice) }
    } : {}) };
  };
  const validClientTurnId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(value);
  const registerBrowserSessionControls = createBrowserSessionControls({
    personas, conversations, envelope, cleanText, fail, activePersonaTurns, retired, archiveWorks: () => conversationWorks?.repo,
    openCodeAvailable: configuredOpenCode(conversationEnv) && !protectedSourcesLocalOnly(conversationEnv),
    validClientTurnId, nestorClient, memberWork, desktopHistory: executeConversation.desktopHistory, reconcileConversation: session => executeConversation.reconcile?.(session)
  });
  registerBrowserSessionControls('/private', 'personal_operator'); visuals.register(personas); brain.register(personas); memberWork.register(personas);
  registerBrowserSessionControls('/family', VOIX_FAMILY_PACK_ID, VOIX_FAMILY_SCOPE_ID, personas, null, VOIX_FAMILY_MODE_ID);
  const personalAttachments = sessionId => require('../../src/services/conversations/ephemeralSessions').ephemeralId(sessionId)
    ? conversations.ephemeralAttachments(sessionId) : runtimeServices.attachments.forConversation({
    surface: 'household', sessionId, packId: 'personal_operator', scopeId: 'personal'
  });
  const conversationWorks = require('./conversation-work-runtime').registerWorkRuntime({
    router: personas, conversations, tasks: personalTasks, agentClient, continuity: nestorClient, activePersonaTurns,
    env: conversationEnv, logger, screenPages, ambient, attachmentStore: personalAttachments, capability: runtimeServices.conversationWorks });
  const personalSessionScope = sessionId => ({ sessionId, packId: 'personal_operator', scopeId: 'personal' }), familySessionScope = sessionId => ({ sessionId, packId: 'kidx_nestor', scopeId: 'family' });
  personas.get('/private/sessions/:sessionId/export', async (req, res) => {
    try {
      res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename="agentx-conversation.json"` });
      await conversations.exportSession(personalSessionScope(req.params.sessionId), res);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      return fail(res, error.statusCode || 500, error.statusCode ? error.message : 'Export unavailable.', error.code);
    }
  });
  personas.delete('/:space(private|family)/sessions/:sessionId', async (req, res) => { // explicit confirmation, no authenticated human identity
    if (req.body?.confirmation !== 'DELETE CONVERSATION') return fail(res, 400, 'Confirm deleting this conversation.', 'CONVERSATION_DELETE_CONFIRMATION_REQUIRED');
    if (activePersonaTurns.has(req.params.sessionId)) return fail(res, 409, 'Stop the current answer before deleting the conversation.', 'VOICE_TURN_IN_PROGRESS');
    try { presentationCompanion.drop(req.params.sessionId); return envelope(res, await conversations.deleteSession((req.params.space === 'family' ? familySessionScope : personalSessionScope)(req.params.sessionId))); }
    catch (error) { return fail(res, error.statusCode || 500, error.statusCode ? error.message : 'Deletion incomplete. Try again to finish.', error.code); }
  });
  require('./attachment-routes').registerAttachmentRoutes(personas, { express, personalAttachments, conversations, conversationEnv, envelope, fail });
  require('./screen-capture-routes').registerScreenCaptureRoutes(personas, { envelope, fail });
  const conversationImages = require('./conversation-images').createConversationImages({ conversations, visuals });
  conversationImages.register(personas);
  personas.use('/family/visuals', require('../../routes/family-visuals').createRouter());
  const presentationCompanion = require('./presentation-companion').registerPresentationCompanion({ router: personas,
    conversations, memory: ownerMemory, inference: runtimeServices.inference, catalog: screenPages, consumerContract: HOUSEHOLD_CONSUMER_CONTRACT,
    env: conversationEnv, envelope, fail, logger, preferenceStore, images: conversationImages });
  if (preferenceStore) app.locals.householdSettings = { images: presentationCompanion.preferences,
    nestor: { service: preferencesFor(false), onSaved: () => brain.reconfigure(false) },
    family: { service: preferencesFor(true), onSaved: () => brain.reconfigure(true) }
  };
  // The opening warm-up builds its instructions through the turn handler, so both send the same prompt prefix.
  const warmup = createVoiceWarmup({ conversations, executeConversation, conversationBackend, conversationEnv, packById, requireNativeAgent,
    agentIdFor, logger, instructions: (...args) => handlePersonaTurn.openingInstructions(...args) });
  warmup.register(personas);
  const kitchenTimer = require('../../src/services/familyKitchenTimer').createFamilyKitchenTimer({ mongoose });
  const tidySession = require('../../src/services/familyTidySession').createFamilyTidySession({ conversations, familyTasks,
    frame: require('../../src/services/photos/photoFrameService').createPhotoFrameService() });
  const handlePersonaTurn = createPersonaTurnHandler({
    logger, runtimeServices, conversations, conversationEnv, executeConversation, requireNativeAgent, retired, preferencesFor, conversationWorks, artx, ambient,
    familyTasks, ownerMemory, familyMemory, notesFor, personalAttachments, knowledgeState, openHold, openingPayload, kitchenTimer, tidySession,
    sounds, visuals, brain, memberWork, conversationImages, screenPages, warmup, presentationCompanion, activePersonaTurns, validClientTurnId,
    envelope, fail, cleanText, assessSafety, childBoundaryReply, escalationReply, detectMemoryRequest,
    packById, packSummary, modeSummary, publicSession, systemPromptFor, spokenReplyLanguage,
    sessionHistoryMessages, loadSessionAuditRows,
    MEMORY_RECALL_LIMIT, PERSONAL_OPERATOR_SURFACE_CONTRACT, VOIX_FAMILY_PACK_ID
  });
  personas.post('/sessions/:sessionId/turns/text', (req, res) => handlePersonaTurn(req, res, 'child'));
  personas.post('/private/sessions/:sessionId/turns/text', (req, res) => handlePersonaTurn(req, res, 'private'));
  personas.post('/family/sessions/:sessionId/turns/text', (req, res) => handlePersonaTurn(req, res, 'child', { packId: VOIX_FAMILY_PACK_ID, modeId: VOIX_FAMILY_MODE_ID, scopeId: VOIX_FAMILY_SCOPE_ID, browser: true }));
  registerNativeConsumers(app, {
    express, standardJsonParser, conversations, conversationEnv, activePersonaTurns,
    createPersonaSession, createNativeFamilySession, handlePersonaTurn, registerBrowserSessionControls, openingPayload,
    envelope, fail, cleanText
  });

  personas.get('/audit/recent', async (req, res) => {
    try {
      const query = {};
      if (req.query.packId) query.packId = cleanText(req.query.packId, 64);
      if (req.query.scopeId) query.scopeId = cleanScope(req.query.scopeId);
      if (req.query.sessionId) query.sessionId = cleanText(req.query.sessionId, 64);
      // A parent journal wants every child-facing lane, not one hard-coded pack.
      // Deriving it from childSafe means a new kid pack is covered on the day it
      // ships instead of silently staying invisible to the parent.
      if (String(req.query.childSafe) === 'true') {
        const childPacks = PACKS.filter((entry) => entry.childSafe).map((entry) => entry.id);
        const requested = typeof query.packId === 'string' ? [query.packId] : null;
        query.packId = { $in: requested ? requested.filter((id) => childPacks.includes(id)) : childPacks };
      }
      const limit = Math.max(1, Math.min(Number(req.query.limit) || 40, 200));
      const rows = await conversations.listTurns(query, { sort: { createdAt: -1 }, limit: limit });
      return envelope(res, { audit: rows.map(publicAudit) });
    } catch (error) {
      return fail(res, 500, error.message, 'VOICE_PERSONA_AUDIT_FAILED');
    }
  });
  personas.get('/alerts', async (req, res) => {
    try {
      const query = { parentAttention: true };
      if (req.query.packId) query.packId = cleanText(req.query.packId, 64);
      if (req.query.scopeId) query.scopeId = cleanScope(req.query.scopeId);
      const rows = await conversations.listTurns(query, { sort: { createdAt: -1 }, limit: 50 });
      return envelope(res, {
        alerts: {
          count: rows.length,
          requiresAttention: rows.length > 0,
          items: rows.map(publicAudit)
        }
      });
    } catch (error) {
      return fail(res, 500, error.message, 'VOICE_PERSONA_ALERTS_FAILED');
    }
  });
  personas.post('/memory', async (req, res) => {
    const text = cleanText(req.body?.text || req.body?.summary, 4000);
    const pack = packById(req.body?.packId);
    if (!pack || !text) return fail(res, 400, 'packId and text are required', 'VOICE_PERSONA_MEMORY_INVALID');
    try {
      const memory = await notesFor(pack, cleanScope(req.body?.scopeId, pack.defaultScopeId)).record({
        topic: cleanText(req.body?.topic || 'general', 80),
        text,
        type: req.body?.type === 'summary' ? 'summary' : 'fact'
      });
      return envelope(res, { memory }, 201);
    } catch (error) {
      return fail(res, 500, error.message, 'VOICE_PERSONA_MEMORY_SAVE_FAILED');
    }
  });
  personas.post('/memory/summary', async (req, res) => {
    const text = cleanText(req.body?.summary || req.body?.text, 4000);
    const pack = packById(req.body?.packId);
    if (!pack || !text) return fail(res, 400, 'packId and summary are required', 'VOICE_PERSONA_MEMORY_INVALID');
    try {
      const memory = await notesFor(pack, cleanScope(req.body?.scopeId, pack.defaultScopeId)).record({
        topic: cleanText(req.body?.topic || 'general', 80),
        text,
        type: 'summary'
      });
      return envelope(res, { memory }, 201);
    } catch (error) {
      return fail(res, 500, error.message, 'VOICE_PERSONA_MEMORY_SAVE_FAILED');
    }
  });
  personas.post('/memory/search', async (req, res) => {
    const pack = packById(req.body?.packId);
    if (!pack) return fail(res, 400, 'packId is required', 'VOICE_PERSONA_MEMORY_INVALID');
    try {
      const needle = cleanText(req.body?.query, 200);
      const { notes: rows } = await notesFor(pack, cleanScope(req.body?.scopeId, pack.defaultScopeId)).list({ query: needle, limit: 20 });
      return envelope(res, { memory: { count: rows.length, results: rows } });
    } catch (error) {
      return fail(res, 500, error.message, 'VOICE_PERSONA_MEMORY_SEARCH_FAILED');
    }
  });
  app.use('/api/voice-personas', personas);

  registerSecretaryRoutes(app, {
    express, standardJsonParser, envelope, personalTasks, fail, CORE_SELF_URL,
    coreBriefingReads: api.coreBriefingReads,
    bridgeProjection, secretaryMail, familyTasks, models, knowledgeState, mongoose
  });
  const plantAssistant = runtimeServices.household?.plants
    ? require('../../src/services/householdPlantAssistant').createPlantAssistant({ inference: runtimeServices.inference, consumerContract: HOUSEHOLD_CONSUMER_CONTRACT, logger })
    : null;
  const plantCapture = plantAssistant ? require('../../src/services/householdPlantCapture').createPlantCapture({ assistant: plantAssistant }) : null;
  registerSecretaryMcp({ app, standardJsonParser, models, personalTasks, sounds, plantCapture, plants: runtimeServices.household?.plants });

  registerFamilyRoutes({ app, express, familyTasks, standardJsonParser, conversations, ambient, artx, kitchenTimer });
  if (runtimeServices.household?.plants) {
    const proposals = runtimeServices.household.plantProposals || null;
    require('./plant-routes').registerPlantRoutes({ app, express, plants: runtimeServices.household.plants, assistant: plantAssistant, proposals, standardJsonParser });
    if (proposals) require('./plant-proposal-routes').registerPlantProposalRoutes({ app, express, proposals, standardJsonParser });
  }
  registerDeviceAcceptanceRoutes(app, {
    express, standardJsonParser, models, envelope, fail, cleanText
  });

  registerPanelRoutes(app, {
    express, standardJsonParser, CORE_SELF_URL, knowledgeState, cleanText, envelope,
    corePanelReads: api.corePanelReads
  });

  app.get('/api/household/status', (_req, res) => envelope(res, {
    extension: 'agentx-household',
    version: '1.58.12',
    audioRetention: 'ephemeral-memory-only',
    rawAudioPersisted: false,
    capabilities: EXTENSION_CAPABILITIES,
    knowledge: knowledgeState.status
  }));
}

module.exports = {
  id: 'agentx-household',
  version: '1.58.12',
  capabilities: EXTENSION_CAPABILITIES,
  register,
  assessSafety,
  cachedProjectedJson,
  calendarDayKey,
  childBoundaryReply,
  escalationReply,
  cleanScope,
  cleanProfileId,
  dadBriefing,
  dadDesk,
  morningReminderPreview,
  familyChore,
  familyProfile,
  familyRoom,
  familyTimeZone,
  fleetSummary,
  hermesCrew,
  householdActivation,
  openClawCrew,
  packById,
  packSummary,
  inferenceTargetForMode,
  createOpenLaneHold,
  HOUSEHOLD_OPEN_HOLD_WAIT_TIMEOUT_MS,
  HOUSEHOLD_OPEN_HOLD_IDLE_MS,
  HOUSEHOLD_OPEN_HOLD_OWNER,
  plainReply,
  replyLanguageDirective,
  spokenReplyLanguage,
  detectSpeechLanguage,
  normalizeSpeechLanguage,
  speechProfile,
  systemPromptFor,
  detectMemoryRequest,
  forgetMemoryStatement,
  packIdsSharingMemory,
  memoryBlock,
  HOUSEHOLD_CONSUMER_CONTRACT,
  MEMORY_CONTRACT,
  SAFETY_SUPPORT,
  nextRoutineDue,
  nestorKnowledge,
  normalizeVoixTranscriptionMultipart,
  deviceAcceptance,
  publicAudit,
  publicSession,
  publicTask,
  sessionHistoryMessages,
  sortedPersonalTasks
};
