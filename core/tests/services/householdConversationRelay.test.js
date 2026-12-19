'use strict';

// Real HTTP, canonical transcript/intake and production relay/transport logic.
// Native inference and Hermes are synthetic boundary fixtures; no model runs.
const express = require('express'), request = require('supertest');
const { randomUUID } = require('node:crypto');
const { forSurface } = require('../../src/services/surfaceConversationService');
const { createConversationExecutor } = require('../../surfaces/household/conversation-executor');
const { createPersonaTurnHandler } = require('../../surfaces/household/persona-turn');
const { createMemberWork } = require('../../surfaces/household/member-work');
const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
const { inferenceConflict } = require('../../src/services/runtimeInferenceConflict');
const { relayContext } = require('../../src/services/conversations/relayContext');
const packs = require('../../surfaces/household/packs'), prompt = require('../../surfaces/household/persona-prompt');
const records = require('../../surfaces/household/persona-records');
const conversations = forSurface('household');
const PRIMARY = 'http://127.0.0.1:11434', GUARDIAN = 'http://127.0.0.2:11434';
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(fn) { for (let i = 0; i < 400; i++) { if (await fn()) return; await tick(); } throw Error('Fixture did not reach its expected boundary'); }
let world, originalFetch;
async function fixture(backend = 'hermes', enabled = true, { richFamilyPresentation = false, guardianTools = '', personal = false, kitchenTimer, language = 'fr' } = {}) {
  const pack = packs.packById(backend === 'hermes' || personal ? 'personal_operator' : 'kidx_nestor');
  const session = await conversations.createSession({ sessionId: randomUUID(), packId: pack.id, scopeId: pack.defaultScopeId,
    modeId: pack.defaultMode, backend, status: 'active', agentId: pack.childSafe ? 'family' : 'main', turnCount: 0,
    persona: { id: 'nestor', version: 1, name: 'Nestor', identity: 'Synthetic personality.', voice: {} }, voice: { language } });
  const env = { HOUSEHOLD_GUARDIAN_TOOLS: guardianTools, HOUSEHOLD_HERMES_URL: 'http://hermes.fixture', HOUSEHOLD_HERMES_TOKEN: 'synthetic-private-relay-token',
    ...(richFamilyPresentation && { HOUSEHOLD_FAMILY_TOOLS: 'iss_passes,web_search,network_devices' }),
    ...(enabled && { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' }) };
  const state = { busy: true, failure: null, backup: true, held: true, runs: [], inference: [], releases: [], completed: new Set(), active: new Map(),
    ambientReads: { current: 0, tomorrow: 0 }, forecastView: null };
  global.fetch = jest.fn(async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/runs') {
      const body = JSON.parse(options.body), run = { id: 'run_' + randomUUID(), key: options.headers['Idempotency-Key'], body, done: false };
      state.runs.push(run); state.active.set(run.id, run);
      return Response.json({ run_id: run.id });
    }
    const id = path.split('/')[3], run = state.active.get(id);
    if (!run) throw Error('Unknown native identity');
    if (path.endsWith('/stop')) { run.cancelled = true; state.releases.forEach(resolve => resolve()); return Response.json({}); }
    if (path.endsWith('/events')) return { ok: true, body: (async function* () {
      yield Buffer.from('data: ' + JSON.stringify({ event: 'tool.started', run_id: id, tool: 'synthetic_native_work' }) + '\n\n');
      if (state.held && state.runs.length === 1) await new Promise(resolve => {
        state.releases.push(resolve); options.signal?.addEventListener('abort', resolve, { once: true });
      });
      options.signal?.throwIfAborted();
      if (state.streamedText) yield Buffer.from('data: ' + JSON.stringify({ event: 'message.delta', run_id: id, delta: state.streamedText }) + '\n\n');
      run.done = true;
      yield Buffer.from('data: ' + JSON.stringify({ event: run.cancelled ? 'run.cancelled' : 'run.completed', run_id: id }) + '\n\n');
    })() };
    if (state.holdStatus) await new Promise(resolve => { state.releaseStatus = resolve; });
    if (state.nativeUnavailable) return { ok: false, status: 503 };
    if (run.receipt) return Response.json(run.receipt);
    return Response.json({ run_id: state.foreignRun ? 'run_foreign' : id, status: run.cancelled ? 'cancelled' : run.done ? 'completed' : 'running',
      completed: run.done, partial: state.partial === true, output: state.nativeOutput || 'Résultat natif original vérifié.', runtime: { provider: 'synthetic', model: 'synthetic-main' } });
  });
  const local = jest.fn(async (input, options = {}) => {
    state.inference.push(input);
    if (input.model === 'synthetic-main' && state.busy) {
      if (state.unreachable) throw Object.assign(Error('synthetic host unreachable before dispatch'),
        { ollamaRequestNotSent: true, code: 'ECONNREFUSED' });
      const now = new Date();
      const failure = state.failure || inferenceConflict({ inferences: [{ state: 'ACTIVE', host: PRIMARY,
        mode: 'shared', model: 'synthetic-main', acquiredAt: now, expiresAt: new Date(+now + 60000) }] },
      { host: PRIMARY, mode: input.exclusiveHost || options.requireIdleHost ? 'exclusive' : 'shared', resourceIds: [] }, now);
      throw Object.assign(Error('Refused before dispatch'), { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure });
    }
    if (input.model === 'synthetic-main' && input.format?.properties?.mode) {
      const content = JSON.stringify({ mode: 'parler', texte: 'Le principal a repris.' });
      return { ok: true, stream: [JSON.stringify({ model: 'synthetic-main', message: { content }, done: true, done_reason: 'stop' })],
        completion: Promise.resolve({ completed: true, terminalComplete: true }),
        metadata: { model: input.model, hostUrl: PRIMARY } };
    }
    if (guardianTools && input.model === 'synthetic-guardian' && !input.messages.some(message => message.role === 'tool')) {
      const names = new Set((input.tools || []).map(tool => tool.function.name));
      const tool_calls = [{ function: { name: 'math', arguments: { operation: 'add', a: 8, b: 5 } } },
        { function: { name: 'weather', arguments: {} } }].filter(call => names.has(call.function.name));
      if (tool_calls.length) return { ok: true, body: { message: { content: '', tool_calls } }, metadata: { model: input.model } };
    }
    if (state.backupStream && input.model === 'synthetic-guardian') return { ok: true,
      stream: (async function* () {
        yield Buffer.from(JSON.stringify({ message: { content: state.guardianText || 'Je peux continuer la discussion.' }, done: true }) + '\n');
      })(), completion: state.streamCompletion || Promise.resolve({ completed: true, terminalComplete: true }),
      metadata: { model: input.model } };
    return { ok: true, body: { message: { content: ['synthetic-main', 'synthetic-thinker'].includes(input.model) ? 'Réponse du principal.' : 'Je peux continuer la discussion.' } },
      metadata: { model: input.model } };
  });
  const continuity = createConversationContinuity({ execute: local, readPolicy: () => JSON.stringify({ hosts: state.relayHosts || ['guardian'] }),
    readSnapshot: async () => ({ hosts: { primary: PRIMARY, guardian: GUARDIAN, vocal: 'http://127.0.0.3:11434' }, tasks: Object.fromEntries(
      ['daily_operator', 'general_chat', 'voice_persona_chat', 'nestor_answer_light'].filter(name => !state.familyOnly || name !== 'daily_operator').map(name => [name,
        { model: 'synthetic-main', hostUrl: PRIMARY, pinAligned: true, contextSize: 32768 }])) }),
    deps: { hostPreferenceService: { getByHost: async () => ({ pinnedModels: state.backup ? [{ model: 'synthetic-guardian', contextSize: 8192 }] : [] }) },
      assertHostAvailableForConsumer: async () => {}, modelsMatch: (a, b) => a === b,
      fetch: async () => ({ ok: true, json: async () => ({ models: [{ name: 'synthetic-guardian', context_length: 8192 }] }) }) },
    readActivity: async target => { state.observedHost = target.hostUrl; return state.currentActivity; },
    observeFamilyOccupation: async () => state.busy && !state.failure,
    readWork: async () => { throw Error('A queue label must not establish occupation'); }, log: { warn() {} } });
  const execute = createConversationExecutor({ conversations, env, inference: { execute: local, conversation: continuity },
    recordRuntimeUsage: async () => {}, agentClient: () => { throw Error('No native OpenClaw or owner bus in these paths'); } });
  const activePersonaTurns = new Map(), memberWork = createMemberWork({ conversations });
  const envelope = (res, data, code = 200) => res.status(code).json({ data });
  const fail = (res, code, message, error) => res.status(code).json({ message, code: error });
  const handler = createPersonaTurnHandler({ logger: null, kitchenTimer, runtimeServices: { attachments: { ids: () => [] } }, conversations,
    conversationEnv: env, executeConversation: execute, requireNativeAgent: async () => { throw Error('No OpenClaw runtime'); },
    familyTasks: { listProfileDetails: async () => ({ profiles: [] }), listProfiles: async () => ({ profiles: [] }), room: async () => ({ room: { available: [] } }) },
    ownerMemory: {}, familyMemory: {}, notesFor: () => ({ search: async () => ({ notes: [] }) }),
    personalAttachments: () => ({ prepare: async messages => messages }), knowledgeState: { config: null, status: { status: 'disabled' } },
    openHold: {}, openingPayload: () => ({}), sounds: { select: () => null, get: () => null }, visuals: { sources: () => richFamilyPresentation ? ['web', 'photos'] : [] },
    ...(guardianTools && { ambient: { weather: async () => ({ temperatureC: 4, fetchedAt: new Date().toISOString() }) } }),
    brain: { cancel() {}, schedule() { state.reviews = (state.reviews || 0) + 1; }, contextFor: () => '' }, memberWork, activePersonaTurns,
    ...(richFamilyPresentation && { ambient: {
      preparedWeather: async () => state.prepared,
      weather: async () => { state.ambientReads.current++; return { condition: 'Nuageux', temperatureC: 4.5, fetchedAt: new Date().toISOString() }; },
      forecastTomorrow: async (options) => { state.ambientReads.tomorrow++; return state.forecastView?.(options); }
    }, screenPages: require('../../surfaces/household/screen-services').createScreenServices({ env }),
      conversationImages: require('../../surfaces/household/conversation-images').createConversationImages({ conversations,
        service: { status: () => ({ configured: true, conversationProfile: 'synthetic' }),
          listForConversation: scope => state.drawingReceipts?.(scope) || [] } }) }),
    validClientTurnId: id => /^[a-zA-Z0-9-]{16,80}$/.test(id), envelope, fail, cleanText: value => String(value || '').trim(),
    assessSafety: prompt.assessSafety, childBoundaryReply: prompt.childBoundaryReply, escalationReply: prompt.escalationReply,
    detectMemoryRequest: prompt.detectMemoryRequest, packById: packs.packById, packSummary: packs.packSummary, modeSummary: packs.modeSummary,
    publicSession: records.publicSession, systemPromptFor: prompt.systemPromptFor, spokenReplyLanguage: prompt.spokenReplyLanguage,
    sessionHistoryMessages: records.sessionHistoryMessages, loadSessionAuditRows: records.loadSessionAuditRows,
    MEMORY_RECALL_LIMIT: prompt.MEMORY_RECALL_LIMIT, PERSONAL_OPERATOR_SURFACE_CONTRACT: packs.PERSONAL_OPERATOR_SURFACE_CONTRACT, VOIX_FAMILY_PACK_ID: 'kidx_nestor' });
  const app = express(); app.use(express.json());
  app.post('/sessions/:sessionId/turns/text', (req, res) => handler(req, res, pack.childSafe ? 'child' : 'private',
    pack.childSafe ? { browser: true, packId: pack.id, modeId: pack.defaultMode, scopeId: pack.defaultScopeId } : null));
  const mountControls = require('../../surfaces/household/browser-session-controls').createBrowserSessionControls({ personas: app, conversations,
    activePersonaTurns, envelope, fail, cleanText: value => String(value || ''), validClientTurnId: () => true, memberWork,
    reconcileConversation: execute.reconcile });
  mountControls('', pack.id, pack.defaultScopeId);
  if (!pack.childSafe) mountControls('/private', pack.id, pack.defaultScopeId);
  const send = (text, id = randomUUID(), channel = 'voice', stream = true) => request(app).post(`/sessions/${session.sessionId}/turns/text`).send({ text, turnId: id, channel, stream });
  return { ...state, state, session, app, send, execute, local, env, activePersonaTurns, memberWork, release: () => { state.held = false; state.releases.forEach(resolve => resolve()); } };
}
const events = response => response.text.trim().split('\n').map(line => JSON.parse(line));
const done = response => events(response).find(event => event.type === 'done')?.data;
beforeEach(() => { originalFetch = global.fetch; });
afterEach(async () => { world?.release(); await until(() => !world || world.activePersonaTurns.size === 0
  && world.memberWork.active(world.session.sessionId).length === 0); global.fetch = originalFetch; });

test.each([false, true])('a missing drawing receives its scoped status before either model when primary busy=%s', async busy => {
  world = await fixture('agentx', true, { richFamilyPresentation: true });
  world.state.busy = busy;
  const { sessionId, packId, scopeId } = world.session, id = randomUUID();
  world.state.drawingReceipts = jest.fn(scope => {
    expect(scope).toEqual({ surface: 'household', sessionId, packId, scopeId });
    return [{ id, state: 'failed', runtimeRestored: true }];
  });
  await conversations.recordTurn({ sessionId, packId, scopeId, traceId: randomUUID(), inputText: 'Synthetic drawing',
    replyText: 'Synthetic admission', display: [{ id: 'drawing', kind: 'image', source: 'local', status: 'accepted', operation: { id } }] });
  const turnId = randomUUID();
  const report = 'Peux-tu me montrer le dernier dessin ? Je ne vois pas ton image.';
  const result = done(await world.send(report, turnId).expect(200));
  expect(result.reply.text).toBe('La création de ton dessin a échoué.');
  expect(result.routing.tier).toBe('deterministic');
  await world.send(report, turnId).expect(202);
  expect(world.state.drawingReceipts).toHaveBeenCalledTimes(1);
  expect(world.state.inference).toHaveLength(0);
  expect(world.state.runs).toHaveLength(0);
});

test.each(['voice', 'text'])('direct personal %s returns to its original task with one attributed exchange and no replay', async channel => {
  world = await fixture('agentx', true, { personal: true });
  world.state.unreachable = true;
  const id = randomUUID(), question = 'Explique les nuages.';
  const first = await world.send(question, id, channel).expect(200);
  expect(done(first).reply.text).toBe('Je peux continuer la discussion.');
  expect(world.state.inference.map(call => call.model)).toEqual(['synthetic-main', 'synthetic-guardian']);
  expect(world.state.inference[1].tools).toBeUndefined();
  await world.send(question, id, channel).expect(202);
  expect(world.state.inference).toHaveLength(2);
  world.state.busy = false;
  const next = await world.send('Continuons.', randomUUID(), channel).expect(200);
  expect(done(next).reply.text).toBe('Réponse du principal.');
  const resumed = world.state.inference.at(-1);
  expect(resumed.taskType).toBe(channel === 'voice' ? 'voice_persona_chat' : 'general_chat');
  expect(resumed.messages[0].content).toContain('explicitly identify any necessary correction');
  expect(JSON.stringify(resumed.messages).match(/Temporary relay reply/g)).toHaveLength(1);
  expect(JSON.stringify(resumed.messages)).toContain(question);
  expect(world.state.runs).toHaveLength(0);
});

test.each(['voice', 'text'])('Family %s relays on a real admission conflict, retains child safety and returns to its unchanged primary route', async channel => {
  world = await fixture('agentx');
  const id = randomUUID(), reply = await world.send('Explique les nuages.', id, channel).expect(200);
  expect(done(reply).reply.text).toBe('Je peux continuer la discussion.');
  expect(world.state.inference.map(input => input.model)).toEqual(['synthetic-main', 'synthetic-guardian']);
  expect(world.local.mock.calls[0][1].requireIdleHost).toBe(true);
  expect(world.state.inference[0].exclusiveHost).toBe(false);
  const backup = world.state.inference[1];
  expect(backup.tools).toBeUndefined(); expect(JSON.stringify(backup)).not.toContain('/api/consumers/nestor');
  expect(backup.messages[0].content).toContain('adaptée aux enfants');
  expect(backup.messages.at(-1).content).toBe('Explique les nuages.');
  expect(done(reply).tools.conversationRelay).toMatchObject({ role: 'relay', completed: true, model: 'synthetic-guardian' });
  const count = world.state.inference.length;
  await world.send('Explique les nuages.', id, channel).expect(202);
  expect(world.state.inference).toHaveLength(count);
  world.state.busy = false;
  const returned = await world.send('Continuons.', randomUUID(), channel).expect(200);
  expect(done(returned).reply.text).toBe('Réponse du principal.');
  const resumed = world.state.inference.at(-1);
  expect(JSON.stringify(resumed.messages)).toContain('Temporary relay reply; playback unverified');
  expect(JSON.stringify(resumed.messages)).toContain('Explique les nuages.');
  expect(JSON.stringify(resumed.messages)).toContain('Je peux continuer la discussion.');
  expect(JSON.stringify(resumed.messages)).toContain('inference_active');
  expect(JSON.stringify(resumed.messages)).not.toContain('"hostKey"');
  expect(resumed.messages[0].content).toContain('explicitly identify any necessary correction');
  expect(world.state.runs).toHaveLength(0);
});

test('a refused Family voice primary finishes current weather from the prepared observation before any guardian call', async () => {
  world = await fixture('agentx', true, { richFamilyPresentation: true });
  world.env.HOUSEHOLD_FAMILY_TOOLS = 'source_read';
  world.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT = 'true';
  const observedAt = new Date().toISOString();
  world.state.prepared = { current: { status: 'available', freshness: { observationAgeMs: 0 },
    data: { temperatureC: -4, condition: 'Nuageux', fetchedAt: observedAt, observedAt } } };
  const weather = () => world.send('Quel temps fait-il dehors ?', randomUUID(), 'voice', true).timeout(3000).expect(200);
  const { Conversation } = require('../../public/js/voice/browser-conversation');
  const played = [];
  let response, speak;
  const voice = new Conversation({
    openAudio: async () => ({ listen(callback) { speak = callback; }, quiet() {}, close() {}, async play(segment) { played.push(segment); } }),
    createSession: async () => world.session, transcribe: async () => 'Quel temps fait-il dehors ?',
    async turn(_session, text, _signal, delta, { turnId, onSayEnd }) {
      response = await world.send(text, turnId, 'voice', true).timeout(3000).expect(200);
      for (const frame of events(response)) {
        if (frame.type === 'delta') delta(frame.delta, frame.language);
        if (frame.type === 'say_end') onSayEnd();
      }
      return done(response).reply;
    },
    synthesize: async segment => segment.text, message() {}
  });
  try {
    await voice.start({ language: 'fr' });
    await speak(new Blob(['synthetic']));
    expect(voice.state).toBe('listening');
    expect(played.join(' ')).toMatch(/moins 4 degrés Celsius/);
  } finally { voice.stop(); }
  expect(world.state.inference.map(call => call.model)).toEqual(['synthetic-main']);
  const speech = events(response).filter(frame => frame.type === 'delta').map(frame => frame.delta).join('');
  expect(speech).toMatch(/moins 4 degrés Celsius/);
  expect(speech).toContain('Nuageux');
  expect(done(response).reply.text).toBe(speech);
  expect(events(response).map(frame => frame.type)).toContain('say_end');
  expect(done(response).tools.conversationContinuity.primaryRefusal.cause).toBe('inference_active');
  expect(done(response).tools.receipts).toEqual([]);
  world.state.prepared.current.data.observedAt = '2020-01-01T12:00:00Z';
  const unavailable = await weather();
  expect(done(unavailable).reply.text).toMatch(/confirmer/);
  expect(events(unavailable).filter(frame => frame.type === 'delta').map(frame => frame.delta).join('')).toBe(done(unavailable).reply.text);
  expect(world.state.inference).toHaveLength(2);
  await world.send('Explique les nuages.', randomUUID(), 'voice', true).expect(200);
  expect(world.state.inference.at(-1).model).toBe('synthetic-guardian');
  world.state.busy = false;
  world.state.prepared.current.data.observedAt = observedAt;
  const healthy = await weather();
  expect(world.state.inference.at(-1).model).toBe('synthetic-main');
  expect(done(healthy).reply.text).toBe('Réponse du principal.');
});

test.each(['inference_recovery_required', 'workload_recovery_required', 'admission_conflict_unclassified'])('Family relays a pre-dispatch %s without claiming occupation', async cause => {
  world = await fixture('agentx'); world.state.failure = { cause, safeToRetry: true, holder: null };
  const response = await world.send('Explique les nuages.').expect(200);
  expect(done(response).model.model).toBe('synthetic-guardian');
  expect(world.state.inference).toHaveLength(2);
  expect(done(response).tools.conversationRelay).toMatchObject({ role: 'relay', completed: true });
  expect(done(response).reply.text).toBe('Je peux continuer la discussion.');
  expect(done(response).tools.conversationRelay).toMatchObject({ handoffCategory: 'unknown', primaryRefusal: { cause } });
});

test.each([
  ['fr-en', 'fr', 'What is the color of the lamp?', 'fr'],
  ['fr-en', 'en', 'De quelle couleur est la lampe ?', 'en'],
  ['en', 'fr', 'De quelle couleur est la lampe ?', 'en'],
  ['fr', 'en', 'What is the color of the lamp?', 'fr']
])('spoken Family maintenance respects %s with a %s default during a language mismatch', async (language, fallback, input, expected) => {
  const { maintenanceMessages } = require('../../src/services/conversations/familyHandoff');
  world = await fixture('agentx', true, { language });
  world.env.HOUSEHOLD_DEFAULT_LANGUAGE = fallback;
  world.state.backup = false;
  world.state.failure = { cause: 'maintenance_active', safeToRetry: true, holder: { type: 'maintenance' } };
  const id = randomUUID(), response = await world.send(input, id).expect(200);
  const speech = events(response).filter(frame => frame.type === 'delta');
  expect(speech.map(frame => frame.delta).join('')).toBe(maintenanceMessages[expected]);
  expect(speech.every(frame => frame.language === expected)).toBe(true);
  expect(done(response).reply).toMatchObject({ language: expected, text: maintenanceMessages[expected] });
  expect(done(response).tools.conversationContinuity).toMatchObject({
    state: 'status_only', automatic: true, handoffCategory: 'maintenance_active', detail: maintenanceMessages[expected]
  });
  expect(done(response).tools.conversationRelay).toBeUndefined();
  expect(world.state.inference).toHaveLength(1);
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id });
  expect(row).toMatchObject({ replyText: maintenanceMessages[expected], speechLanguage: expected });
});

test('typed maintenance keeps its normal Family explanation', async () => {
  world = await fixture('agentx');
  world.state.backup = false;
  world.state.failure = { cause: 'maintenance_active', safeToRetry: true, holder: { type: 'maintenance' } };
  const response = await world.send('Explique la couleur du ciel.', randomUUID(), 'text').expect(200);
  expect(done(response).reply.text).toBe('Big Brain est en maintenance. Réessaie dans un instant.');
});

test('no resident guardian gives an honest status; normal primary and child deterministic safety stay independent', async () => {
  world = await fixture('agentx'); world.state.backup = false;
  const response = await world.send('Explique les nuages.').expect(200);
  expect(done(response).model.model).toBe('agentx-status');
  expect(done(response).reply.text).toBe('Big Brain traite une autre demande. Réessaie dans un instant.');
  expect(done(response).tools).toMatchObject({ status: 'not_run', authority: 'agentx/core', receipts: [],
    conversationContinuity: { state: 'status_only', automatic: true,
      primaryRefusal: { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', cause: 'inference_active' } } });
  expect(world.state.inference).toHaveLength(1);
  world.state.busy = false;
  await world.send('Peux-tu expliquer la pluie ?').expect(200);
  expect(world.state.inference.at(-1).model).toBe('synthetic-main');
});

test.each([['text', 'en', false], ['voice', 'fr', false], ['voice', 'fr', true]])(
  'Hermes %s (%s, explicit input only=%s) answers directly during detached work and resumes the original run', async (channel, language, explicit) => {
  world = await fixture('hermes', true, { language }); const firstId = randomUUID();
  if (explicit) world.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = 'true';
  world.env.HOUSEHOLD_RELAY_GREETING_FR = 'Ancienne salutation.';
  world.env.HOUSEHOLD_RELAY_GREETING_EN = 'Old greeting.';
  world.state.backupStream = channel === 'voice';
  const first = world.send('Compare les deux options.', firstId).then(value => value);
  await until(() => world.state.releases.length > 0);
  const running = (await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime;
  const interrupted = await request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: firstId }).expect(200);
  expect(interrupted.body.data.detached).toBe(true); await first;
  expect(world.state.runs[0].cancelled).toBeUndefined();
  const question = language === 'en' ? 'Can you explain clouds?' : 'Peux-tu expliquer simplement les nuages ?';
  const relayId = randomUUID(), relay = await world.send(question, relayId, channel).expect(200);
  const answer = 'Je peux continuer la discussion.';
  expect(done(relay).reply.text).toBe(answer);
  expect(events(relay).filter(event => event.type === 'delta').map(event => event.delta).join('')).toBe(answer);
  expect((await conversations.getTurn({ sessionId: world.session.sessionId, traceId: relayId })).replyText).toBe(answer);
  expect(world.state.runs).toHaveLength(1);
  expect(world.state.inference.every(input => input.model === 'synthetic-guardian')).toBe(true);
  if (explicit) {
    const messages = world.state.inference.at(-1).messages;
    expect(messages[0].content).toContain('demande quel sujet reprendre');
    expect(messages.filter(m => m.role !== 'system')).toEqual([{ role: 'user', content: question }]);
  }
  expect(done(relay).tools.conversationRelay.relayFor).toMatchObject({ authority: 'hermes', runId: running.runId, turnId: firstId });
  expect(done(relay).continuity).toMatchObject({ status: 'limited', source: 'core.conversation-continuity' });
  expect(done(relay).knowledge).toMatchObject({ enabled: false, used: false });
  const state = (await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime;
  expect(state.runId).toBe(running.runId); expect(state.key).toBe(running.key);
  world.release();
  await until(async () => (await conversations.getTurn({ sessionId: world.session.sessionId, traceId: firstId }))?.outcome === 'completed');
  const original = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: firstId });
  expect(original.replyText).toBe('Résultat natif original vérifié.');
  expect(original.toolEvidence.runId).toBe(running.runId);
  expect(world.memberWork.publicJob(await world.memberWork.wait(world.session.sessionId, firstId)).reply.text).toBe(original.replyText);
  const returned = await world.send('Continue avec ces précisions.').expect(200);
  expect(done(returned).reply.text).toBe('Résultat natif original vérifié.');
  const posted = world.state.runs[1].body;
  if (explicit) {
    expect(posted.input).toEqual([{ role: 'user', content: 'Continue avec ces précisions.' }]);
  } else {
    expect(posted.instructions).toContain('Use only tools actually installed in this Hermes profile');
    expect(posted.instructions).not.toContain('aucun outil');
    expect(JSON.stringify(posted.input)).toContain('Core temporary relay dialogue');
    expect(JSON.stringify(posted.input)).toContain(question);
    expect(posted.instructions).toContain('explicitly identify any necessary correction');
  }
  const history = await request(world.app).get(`/sessions/${world.session.sessionId}/history`).expect(200);
  expect(history.body.data.turns.find(turn => turn.clientTurnId === relayId).replyText).toBe(answer);
  expect(history.body.data.turns.filter(turn => turn.clientTurnId === firstId)).toHaveLength(1);
  expect(history.body.data.turns.find(turn => turn.clientTurnId === firstId).replyText).toBe(original.replyText);
  const count = world.state.runs.length;
  await world.send('Compare les deux options.', firstId).expect(202);
  expect(world.state.runs).toHaveLength(count);
});

test('a stale Hermes running label without its active transport produces status, no guardian and no new native launch', async () => {
  world = await fixture();
  const id = 'run_stale';
  world.state.active.set(id, { id, done: false });
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: { hermesRuntime: {
    state: 'running', runId: id, key: 'synthetic-old-key', sessionKey: 'agentx:personal:' + world.session.sessionId, turnId: randomUUID() } } });
  const response = await world.send('Tu avances ?').expect(200);
  expect(done(response).model.model).toBe('agentx-status');
  expect(world.state.runs).toHaveLength(0); expect(world.state.inference).toHaveLength(0);
});

test('relay text is scoped reference data, revokes on erasure, and cannot become a receipt from model/browser declarations', async () => {
  world = await fixture('agentx'); await world.send('Explique les nuages.').expect(200);
  expect(await relayContext(conversations, world.session)).toContain('Core temporary relay dialogue');
  const other = await conversations.createSession({ sessionId: randomUUID(), packId: 'personal_operator', scopeId: 'personal', modeId: 'operator', status: 'active' });
  expect(await relayContext(conversations, other)).toBe('');
  await conversations.recordTurn({ sessionId: other.sessionId, packId: other.packId, scopeId: other.scopeId, traceId: randomUUID(),
    inputText: 'Synthetic declaration', replyText: 'I am the guardian', outcome: 'completed', model: 'synthetic-guardian', speaker: { role: 'relay' } });
  expect(await relayContext(conversations, other)).toBe('');
  await conversations.deleteSession({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId });
  await expect(relayContext(conversations, world.session)).rejects.toMatchObject({ statusCode: 404 });
});

test('voice relay streams only the answer and waits for Core terminal completion before canonical publication', async () => {
  world = await fixture('agentx'); world.state.backupStream = true;
  let complete;
  world.state.streamCompletion = new Promise(resolve => { complete = resolve; });
  const id = randomUUID(); let finished = false;
  const response = world.send('Explique les nuages.', id).then(value => { finished = true; return value; });
  await until(() => world.state.inference.length === 2);
  await tick();
  expect(finished).toBe(false);
  expect((await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id })).outcome).toBe('pending');
  complete({ completed: true, terminalComplete: true });
  const result = await response;
  const spoken = events(result).filter(event => event.type === 'delta').map(event => event.delta).join('');
  expect(spoken).toBe('Je peux continuer la discussion.');
  expect(done(result).reply.text).toBe(spoken);
  expect((await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id })).toolEvidence.conversationRelay.completed).toBe(true);
});

test('interrupted relay speech settles only its original turn, retains Main and never replays that relay after reconnect', async () => {
  world = await fixture('agentx'); world.state.backupStream = true;
  let complete; world.state.streamCompletion = new Promise(resolve => { complete = resolve; });
  const id = randomUUID(), response = world.send('Explique les nuages.', id).then(value => value);
  await until(() => world.state.inference.length === 2);
  const stopped = request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id, stop: true }).then(value => value);
  await until(() => world.activePersonaTurns.get(world.session.sessionId)?.abort.signal.aborted);
  complete({ completed: true, terminalComplete: true });
  await response; expect((await stopped).status).toBe(200);
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id });
  expect(row.outcome).toBe('cancelled'); expect(row.toolEvidence?.conversationRelay).toMatchObject({ completed: false, fragment: { playback: 'unverified' } });
  const count = world.state.inference.length;
  await world.send('Explique les nuages.', id).expect(202);
  expect(world.state.inference).toHaveLength(count);
  world.state.busy = false;
  await world.send('Continuons.').expect(200);
  expect(world.state.inference.at(-1).model).toBe('synthetic-main');
});

test('uncertain streamed completion retains fragments without a complete receipt or inference retry', async () => {
  world = await fixture('agentx'); world.state.backupStream = true;
  world.state.streamCompletion = Promise.reject(Object.assign(Error('Unconfirmed native release'), { code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' }));
  void world.state.streamCompletion.catch(() => {});
  const id = randomUUID(), response = await world.send('Explique les nuages.', id);
  expect(events(response).some(event => event.type === 'error')).toBe(true);
  await until(() => world.activePersonaTurns.size === 0);
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id });
  expect(row.outcome).toBe('failed'); expect(row.toolEvidence?.conversationRelay).toMatchObject({ completed: false, fragment: { playback: 'unverified' } });
  await world.send('Explique les nuages.', id).expect(202);
  expect(world.state.inference).toHaveLength(2);
});

test('the opt-in flag leaves reviewer scheduling and the existing ordinary transport independent', async () => {
  world = await fixture('agentx', false); world.state.busy = false;
  const result = await world.send('Explique les nuages.').expect(200);
  expect(done(result).tools.conversationRelay).toBeUndefined();
  expect(world.state.reviews).toBe(1);
  expect(world.state.inference).toHaveLength(1);
  expect(world.state.inference[0].model).toBeUndefined();
});

test('the relay preserves reviewer scheduling and respects disabled Core history on the main return', async () => {
  world = await fixture('agentx'); await world.send('Explique les nuages.').expect(200);
  expect(world.state.reviews).toBe(1);
  world.state.busy = false;
  await world.execute({ backend: 'agentx', session: world.session, pack: packs.packById('kidx_nestor'), text: 'Continuons.',
    channel: 'voice', turnId: randomUUID(), history: [], agentxInstructions: 'Synthetic family guard.',
    conversationFeatures: { historyContext: false }, streaming: false });
  expect(JSON.stringify(world.state.inference.at(-1).messages)).not.toMatch(/Temporary relay reply|Core temporary relay dialogue|Explique les nuages/);
});

test.each(['nativeUnavailable', 'foreignRun'])('Hermes %s observation cannot establish occupation despite a live transport', async condition => {
  world = await fixture(); const id = randomUUID();
  const first = world.send('Compare les deux options.', id).then(value => value);
  await until(() => world.state.releases.length > 0);
  await request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id }).expect(200); await first;
  world.state[condition] = true;
  const response = await world.send('Tu avances ?').expect(200);
  expect(done(response).model.model).toBe('agentx-status');
  expect(world.state.runs).toHaveLength(1); expect(world.state.inference).toHaveLength(0);
  world.state[condition] = false; world.release();
});

test('explicit Stop reaches the same detached Hermes run and never substitutes another native action', async () => {
  world = await fixture(); const id = randomUUID();
  const first = world.send('Compare les deux options.', id).then(value => value);
  await until(() => world.state.releases.length > 0);
  await request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id }).expect(200); await first;
  const run = world.state.runs[0];
  await request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id, stop: true }).expect(200);
  await until(() => run.cancelled === true);
  await until(async () => (await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime.state === 'cancelled');
  expect(world.state.runs).toHaveLength(1); expect(world.state.inference).toHaveLength(0);
});

test('Family deterministic danger protection still precedes primary and guardian inference', async () => {
  world = await fixture('agentx');
  const response = await world.send('Y a-t-il une urgence ?').expect(200);
  expect(done(response).safety.deterministicEscalation).toBe(true);
  expect(world.state.inference).toHaveLength(0);
  expect(world.state.runs).toHaveLength(0);
});

test.each([true, false])('a divergent Hermes reply stays failed after return and history reads (reconnect first: %s)', async reconnectFirst => {
  world = await fixture();
  world.release();
  const id = randomUUID(), url = '/private/sessions/' + world.session.sessionId + '/history';
  const question = 'Raconte une histoire.';
  world.state.streamedText = 'Le début réellement reçu.';
  world.state.nativeOutput = 'Une réponse différente.';
  const interrupted = await world.send(question, id, 'text').expect(200);
  expect(events(interrupted)).toContainEqual(expect.objectContaining({ type: 'error', code: 'HERMES_OUTPUT_MISMATCH' }));
  expect(done(interrupted)).toBeUndefined();
  // The HTTP error ends the stream before the handler's finally settles the turn.
  await until(() => world.activePersonaTurns.size === 0);
  const saved = await conversations.getSession({ sessionId: world.session.sessionId });
  expect(saved.hermesRuntime.deliveryError).toBe('HERMES_OUTPUT_MISMATCH');
  const read = async turnId => (await request(world.app).get(url).query({ turnId }).expect(200)).body.data.turn;
  const first = await read(id);
  const key = 'agentx:personal:' + world.session.sessionId;
  expect(first).toMatchObject({ outcome: 'failed', replyText: world.state.streamedText,
    toolEvidence: { runId: world.state.runs[0].id, sessionKey: key } });
  const history = async () => (await request(world.app).get(url).expect(200)).body.data;
  if (reconnectFirst) {
    const reconnect = await history();
    expect(reconnect.turns).toEqual([first]);
    expect(reconnect.policy.nativeRecovery.state).toBe('failed');
    await world.send(question, id, 'text').expect(202);
    expect(world.state.runs).toHaveLength(1);
  } else {
    // A receipt written before the upgrade has no delivery marker.
    await conversations.updateSession({ sessionId: world.session.sessionId }, { $unset: { 'hermesRuntime.deliveryError': 1 } });
  }
  world.state.streamedText = '';
  world.state.nativeOutput = 'Le retour est confirmé.';
  const nextId = randomUUID();
  await world.send('Continue le jeu.', nextId, 'text').expect(200);
  await until(() => world.activePersonaTurns.size === 0);
  const returned = await read(nextId);
  expect(returned).toMatchObject({ outcome: 'completed', replyText: world.state.nativeOutput,
    toolEvidence: { runId: world.state.runs[1].id, sessionKey: key } });
  for (let i = 0; i < 2; i++) expect((await history()).turns).toEqual([first, returned]);
  expect(await read(id)).toEqual(first);
  expect(world.state.runs).toHaveLength(2);
});

test('a restart between a mismatched receipt and settlement cannot publish the divergent answer', async () => {
  world = await fixture();
  const { sessionId, packId, scopeId, modeId } = world.session;
  const id = randomUUID(), runId = 'run_diverged', sessionKey = 'agentx:personal:' + sessionId;
  const inputText = 'Demande originale.';
  await conversations.acceptTurn({ sessionId, packId, scopeId, modeId, traceId: id, clientTurnId: id, inputText, channel: 'text' });
  await conversations.updateSession({ sessionId }, { $set: { hermesRuntime: {
    state: 'completed', runId, sessionKey, turnId: id, requestText: inputText, deliveryError: 'HERMES_OUTPUT_MISMATCH',
    receipt: { status: 'completed', run_id: runId, output: 'Texte contradictoire.' } } } });
  for (let i = 0; i < 2; i++) {
    const { body } = await request(world.app).get(`/private/sessions/${sessionId}/history`).expect(200);
    expect(body.data.policy.nativeRecovery.state).toBe('failed');
    expect(body.data.turns).toMatchObject([{ traceId: id, outcome: 'failed', replyText: '', toolEvidence: { runId, sessionKey } }]);
  }
  expect(world.state.runs).toHaveLength(0);
});

test('history reconnect recovers the original completed Hermes receipt after restart without launching or replaying anything', async () => {
  world = await fixture(); const id = randomUUID(), nativeId = 'run_retained';
  await conversations.acceptTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId,
    modeId: world.session.modeId, traceId: id, clientTurnId: id, inputText: 'Demande originale.', channel: 'voice' });
  world.state.active.set(nativeId, { id: nativeId, done: true });
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: { hermesRuntime: {
    state: 'running', runId: nativeId, key: 'original-stable-key', sessionKey: 'agentx:personal:' + world.session.sessionId,
    turnId: id, requestText: 'Demande originale.', channel: 'voice' } } });
  const history = await request(world.app).get(`/sessions/${world.session.sessionId}/history`).expect(200);
  expect(history.body.data.policy.nativeRecovery).toEqual({ state: 'completed' });
  expect(history.body.data.turns).toHaveLength(1);
  expect(history.body.data.turns[0]).toMatchObject({ traceId: id, inputText: 'Demande originale.', replyText: 'Résultat natif original vérifié.', outcome: 'completed',
    toolEvidence: { runId: nativeId, sessionKey: 'agentx:personal:' + world.session.sessionId } });
  await request(world.app).get(`/sessions/${world.session.sessionId}/history`).expect(200);
  expect((await conversations.readTurns({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId }))).toHaveLength(1);
  expect(world.state.runs).toHaveLength(0); expect(world.state.inference).toHaveLength(0);
  expect((await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime.key).toBe('original-stable-key');
});

async function retainedHermesTurn() {
  const { sessionId, packId, scopeId, modeId } = world.session;
  const id = randomUUID(), runId = 'run_retained', sessionKey = 'agentx:personal:' + sessionId;
  const inputText = 'Demande originale.', scope = { sessionId, packId, scopeId };
  const receipt = { tool: 'synthetic_read', status: 'completed', authority: 'hermes', runId };
  await conversations.acceptTurn({ ...scope, modeId, traceId: id, clientTurnId: id, inputText, channel: 'text' });
  const journal = { state: 'running', runId, sessionKey, key: 'original-key', turnId: id, requestText: inputText, toolReceipts: [receipt] };
  await conversations.updateSession({ sessionId }, { $set: { hermesRuntime: journal } });
  return { id, inputText, runId, sessionKey, receipt, journal, read: () => conversations.getTurn({ ...scope, traceId: id }),
    lookup: () => request(world.app).get(`/private/sessions/${sessionId}/history`).query({ turnId: id }) };
}

test.each(['failed', 'cancelled', 'interrupted'])('a recovered %s Hermes run closes its pending turn after an outage without replay', async status => {
  world = await fixture();
  const { id, inputText, runId, sessionKey, receipt, read, lookup } = await retainedHermesTurn();
  const native = { run_id: runId, status, error: 'Synthetic private diagnostic' };
  world.state.active.set(runId, { receipt: native });
  world.state.nativeUnavailable = true;
  await lookup().expect(202);
  expect((await read()).outcome).toBe('pending');
  world.state.nativeUnavailable = false;
  await world.send(inputText, id, 'text').expect(202);
  const response = await lookup().expect(200);
  expect(response.body.data.turn).toMatchObject({ traceId: id, replyText: '', outcome: status === 'cancelled' ? 'cancelled' : 'failed',
    toolEvidence: { authority: 'hermes', runId, sessionKey, error: 'HERMES_RUN_' + status.toUpperCase(), receipts: [receipt] } });
  expect(response.text).not.toContain(native.error);
  expect((await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime.receipt).toEqual(native);
  const calls = global.fetch.mock.calls.length;
  world.state.nativeUnavailable = true;
  await request(world.app).get(`/private/sessions/${world.session.sessionId}/history`).expect(200);
  expect(global.fetch).toHaveBeenCalledTimes(calls);
  expect(world.state.runs).toHaveLength(0);
  expect(world.state.inference).toHaveLength(0);
});

test('the next personal request archives an interrupted run before replacing its journal without a history read', async () => {
  world = await fixture();
  const { id, inputText, runId, read } = await retainedHermesTurn();
  world.state.active.set(runId, { receipt: { run_id: runId, status: 'interrupted' } });
  world.release();
  const next = randomUUID();
  await world.send('La suite du jeu.', next, 'text').expect(200);
  await until(() => world.activePersonaTurns.size === 0);
  expect(await read()).toMatchObject({ outcome: 'failed', toolEvidence: { runId, error: 'HERMES_RUN_INTERRUPTED' } });
  await world.send(inputText, id, 'text').expect(202);
  expect(world.state.runs).toHaveLength(1);
  expect(await conversations.getSession({ sessionId: world.session.sessionId })).toMatchObject({
    backend: 'hermes', scopeId: 'personal', hermesRuntime: { state: 'completed', turnId: next, runId: world.state.runs[0].id } });
});

test('a provisional Hermes receipt can become complete for the same run after restart', async () => {
  world = await fixture();
  const { runId, lookup, journal, read } = await retainedHermesTurn();
  const partial = { run_id: runId, status: 'completed', partial: true, output: 'Début' };
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: {
    hermesRuntime: { ...journal, state: 'completed', receipt: partial } } });
  const native = { receipt: partial };
  world.state.active.set(runId, native);
  await lookup().expect(202);
  native.receipt = { run_id: 'run_unrelated', status: 'completed', output: 'Réponse étrangère' };
  await lookup().expect(202);
  expect((await read()).outcome).toBe('pending');
  native.receipt = { run_id: runId, status: 'completed', output: 'Début et fin.' };
  const response = await lookup().expect(200);
  expect(response.body.data.turn).toMatchObject({ outcome: 'completed', replyText: 'Début et fin.', toolEvidence: { runId } });
  expect(world.state.runs).toHaveLength(0);
});

test('a stale read of a provisional receipt cannot replace a confirmed result for the same Hermes run', async () => {
  world = await fixture();
  const { runId, lookup, journal } = await retainedHermesTurn();
  const sessionId = world.session.sessionId;
  const provisional = { ...journal, state: 'completed', receipt: { run_id: runId, status: 'completed', partial: true, output: 'Début' } };
  await conversations.updateSession({ sessionId }, { $set: { hermesRuntime: provisional } });
  world.state.active.set(runId, { receipt: { run_id: runId, status: 'interrupted' } });
  world.state.holdStatus = true;
  const pending = lookup().then(value => value);
  await until(() => world.state.releaseStatus);
  const confirmed = { run_id: runId, status: 'completed', output: 'Réponse confirmée.' };
  await conversations.updateSession({ sessionId }, { $set: { 'hermesRuntime.receipt': confirmed } });
  world.state.releaseStatus();
  expect((await pending).status).toBe(202);
  expect((await conversations.getSession({ sessionId })).hermesRuntime.receipt).toEqual(confirmed);
  const response = await lookup().expect(200);
  expect(response.body.data.turn).toMatchObject({ outcome: 'completed', replyText: confirmed.output });
});

test('a stale history reconciliation cannot overwrite a newer Hermes journal or fabricate a result', async () => {
  world = await fixture(); const id = randomUUID(), nativeId = 'run_old_completed';
  await conversations.acceptTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId,
    modeId: world.session.modeId, traceId: id, clientTurnId: id, inputText: 'Demande originale.', channel: 'voice' });
  world.state.active.set(nativeId, { id: nativeId, done: true });
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: { hermesRuntime: {
    state: 'running', runId: nativeId, key: 'old-key', sessionKey: 'agentx:personal:' + world.session.sessionId,
    turnId: id, requestText: 'Demande originale.' } } });
  world.state.holdStatus = true;
  const pending = request(world.app).get(`/sessions/${world.session.sessionId}/history`).then(value => value);
  await until(() => world.state.releaseStatus);
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: { hermesRuntime: {
    state: 'running', runId: 'run_newer', key: 'new-key', sessionKey: 'agentx:personal:' + world.session.sessionId } } });
  world.state.holdStatus = false; world.state.releaseStatus();
  const history = await pending;
  expect(history.status).toBe(200);
  expect(history.body.data.policy.nativeRecovery).toEqual({ state: 'unknown' });
  expect((await conversations.getSession({ sessionId: world.session.sessionId })).hermesRuntime).toMatchObject({ key: 'new-key', runId: 'run_newer' });
  expect(history.body.data.turns[0].outcome).toBe('pending');
  expect(world.state.runs).toHaveLength(0); expect(world.state.inference).toHaveLength(0);
});

test('a partial Hermes terminal receipt remains unconfirmed and never admits a replacement action', async () => {
  world = await fixture(); const id = randomUUID(), nativeId = 'run_partial';
  await conversations.acceptTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId,
    modeId: world.session.modeId, traceId: id, clientTurnId: id, inputText: 'Demande originale.', channel: 'voice' });
  world.state.active.set(nativeId, { id: nativeId, done: true }); world.state.partial = true;
  await conversations.updateSession({ sessionId: world.session.sessionId }, { $set: { hermesRuntime: {
    state: 'running', runId: nativeId, key: 'partial-original-key', sessionKey: 'agentx:personal:' + world.session.sessionId,
    turnId: id, requestText: 'Demande originale.' } } });
  const history = await request(world.app).get(`/sessions/${world.session.sessionId}/history`).expect(200);
  expect(history.body.data.policy.nativeRecovery).toEqual({ state: 'unconfirmed' });
  expect(history.body.data.turns[0].outcome).toBe('pending');
  await world.send('Nouvelle question.').expect(502);
  expect(world.state.runs).toHaveLength(0); expect(world.state.inference).toHaveLength(0);
});

// Review regressions: exact Family route and interrupted fragment provenance.
test('Family remains usable with a valid family-only route and no personal daily_operator', async () => {
  world = await fixture('agentx'); world.state.familyOnly = true; world.state.busy = false;
  const primary = await world.send('Explique les nuages.').expect(200);
  expect(done(primary).reply.text).toBe('Réponse du principal.');
  world.state.busy = true;
  const backup = await world.send('Pourquoi les nuages changent-ils de forme ?').expect(200);
  expect(done(backup).tools.conversationRelay).toMatchObject({ role: 'relay', completed: true });
  expect(world.state.inference.map(input => input.model)).toEqual(['synthetic-main', 'synthetic-main', 'synthetic-guardian']);
});

test.each([
  ['unrelated turn', 'Dans cet exercice fictif, décris une luciole en une phrase.', null],
  ['explicit current weather', 'Quelle est la météo?', null],
  ['partial tomorrow daytime', 'Quelle est la météo demain?', '07:00'],
  ['overnight only tomorrow', 'Quelle est la météo demain?', '04:00'],
  ['partial tomorrow with current-only tool configured', 'Quelle est la météo demain?', '07:00', 'weather']
])('Family relay fits the unchanged budget and retains only relevant weather: %s', async (scenario, text, forecastHour, guardianTools = '') => {
  world = await fixture('agentx', true, { richFamilyPresentation: true, guardianTools });
  const { familyClock } = require('../../surfaces/household/family-clock');
  let targetDate;
  if (forecastHour) world.state.forecastView = ({ requestAt, timeZone }) => {
    const day = new Date(familyClock({ now: requestAt, timeZone }).localDate + 'T00:00:00Z');
    day.setUTCDate(day.getUTCDate() + 1);
    targetDate = day.toISOString().slice(0, 10);
    return { source: 'Environnement Canada', targetDate, timeZone: 'America/Toronto',
      hourly: [{ localTime: forecastHour, offset: 'GMT-5', temperatureC: 1, condition: 'Nuageux' }] };
  };
  const response = await world.send(text).expect(200);
  expect(done(response).tools.conversationRelay).toMatchObject({ role: 'relay', completed: true });
  const backup = world.state.inference.at(-1);
  expect(backup.model).toBe('synthetic-guardian');
  expect(backup.messages[0].content).toContain(packs.packById('kidx_nestor').systemPrompt);
  const context = backup.messages[0].content;
  expect(context).toContain('The relay has no memory access.');
  expect(context).toContain('Mode contract (');
  expect(context).not.toContain('Core living-source catalogue');
  expect(world.state.ambientReads).toEqual({ current: Number(scenario === 'explicit current weather'), tomorrow: Number(Boolean(forecastHour)) });
  if (scenario === 'explicit current weather') {
    expect(context).toContain('"temperatureC":4.5');
    expect(context).toContain('Environnement Canada');
    expect(context).toContain('never substitute it for observedAt');
  } else {
    expect(context).not.toContain('"temperatureC":4.5');
  }
  if (forecastHour === '07:00') {
    expect(context).toContain('hourly forecast for ' + targetDate);
    expect(context).toContain('["07:00","GMT-5",1,null]');
    expect(context).toContain('Only these listed hours are verified, not the full day');
    expect(context).toContain('Environnement Canada');
  } else if (forecastHour === '04:00') {
    expect(context).toContain('no verified daytime forecast coverage');
    expect(context).not.toContain('["04:00"');
  } else {
    expect(context).not.toContain('Household hourly forecast');
  }
  expect(backup.messages[0].content).not.toContain('iss_passes');
  expect(backup.messages[0].content).not.toContain('source="draw"');
  expect(backup.messages[0].content).not.toContain('destination-id');
  expect(backup.messages.at(-1)).toEqual({ role: 'user', content: text });
  expect(backup.messages.reduce((size, row) => size + row.content.length, 0)).toBeLessThanOrEqual(12000);
  expect(backup.options.num_ctx).toBe(8192);
  expect(backup.options.num_predict).toBe(384);
  expect(backup.tools.map(tool => tool.function.name)).toEqual(['web_search']);
});

test('interrupted guardian fragments keep provenance and unknown playback without claiming a complete reply', async () => {
  world = await fixture('agentx'); world.state.backupStream = true;
  let complete; world.state.streamCompletion = new Promise(resolve => { complete = resolve; });
  const id = randomUUID(), pending = world.send('Explique les nuages.', id).then(value => value);
  await until(() => world.state.inference.length === 2);
  await tick();
  const stopped = request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id, stop: true }).then(value => value);
  await until(() => world.activePersonaTurns.get(world.session.sessionId)?.abort.signal.aborted);
  complete({ completed: true, terminalComplete: true });
  const response = await pending; expect((await stopped).status).toBe(200);
  expect(events(response).filter(event => event.type === 'delta').map(event => event.delta).join('')).toContain('Je peux continuer la');
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id });
  expect(row.outcome).toBe('cancelled');
  expect(row.toolEvidence?.conversationRelay).toMatchObject({ role: 'relay', completed: false,
    fragment: { observation: 'reply_parser_input', playback: 'unverified' } });
  const context = await relayContext(conversations, world.session);
  expect(context).toContain('Je peux continuer la');
  expect(context).toContain('reply_parser_input');
  expect(context).toContain('unverified');
  world.state.busy = false;
  await world.send('Continuons.').expect(200);
  const returned = JSON.stringify(world.state.inference.at(-1).messages);
  expect(returned).toContain('Temporary relay fragment');
  expect(returned).toContain('reply completion and hearing unverified');
  expect(returned).toContain('Je peux continuer la');
});

test.each([16001, 50000])('Hermes opt-in retains its existing %i-character reply contract in the original canonical slot', async size => {
  world = await fixture(); world.state.held = false; world.state.nativeOutput = 'x'.repeat(size);
  const id = randomUUID(), response = await world.send('Développe cette explication.', id, 'text', false).expect(200);
  expect(response.body.data.reply.text).toHaveLength(size);
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id });
  expect(row.outcome).toBe('completed'); expect(row.replyText).toBe(world.state.nativeOutput);
  expect(row.toolEvidence.runId).toBe(world.state.runs[0].id);
  expect(world.state.runs).toHaveLength(1);
});


test.each([['agentx', false], ['agentx', true], ['hermes', false]])('%s relay executes only allowlisted Core reads and duplicate intake never repeats them (unavailable=%s)', async (backend, unavailable) => {
  world = await fixture(backend, true, { guardianTools: 'weather,math' });
  if (unavailable) world.state.failure = { cause: 'admission_conflict_unclassified', safeToRetry: true, holder: null };
  let primary;
  if (backend === 'hermes') {
    primary = world.send('Travail natif fictif indépendant.').then(reply => reply);
    await until(() => world.state.runs.length === 1 && world.state.releases.length === 1);
    await until(() => [...world.activePersonaTurns.values()][0]?.detach?.());
  }
  const id = randomUUID();
  const reply = await world.send('Explique une lecture météo avec ton outil et un calcul.', id).expect(200);
  const data = done(reply);
  if (!data) throw Error('No completed relay: ' + reply.text);
  expect(data.tools).toMatchObject({ status: 'observed', authority: 'agentx/core', offered: ['weather', 'math'],
    conversationRelay: { role: 'relay', completed: true } });
  expect(data.tools.receipts).toHaveLength(2);
  expect(data.tools.receipts.every(receipt => receipt.status === 'completed' && receipt.resultSha256)).toBe(true);
  if (unavailable) expect(data.tools.conversationRelay.primaryRefusal).toEqual({
    code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', cause: 'admission_conflict_unclassified' });
  const guardian = world.state.inference.filter(input => input.model === 'synthetic-guardian');
  expect(guardian).toHaveLength(2);
  expect(guardian[0].tools.map(tool => tool.function.name).sort()).toEqual(['math', 'weather']);
  expect(guardian[1].messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content)))
    .toEqual([expect.objectContaining({ result: 13 }), expect.objectContaining({ data: expect.objectContaining({ temperatureC: 4 }) })]);
  expect(guardian[1].options.num_ctx).toBe(8192);
  const count = world.state.inference.length;
  await world.send('Explique une lecture météo avec ton outil et un calcul.', id).expect(202);
  expect(world.state.inference).toHaveLength(count);
  if (primary) { world.release(); await primary; }
});

test.each([
  ['workload_reserved', 'workload'],
  ['maintenance_active', 'maintenance'],
  ['host_down', null],
  ['unknown', null]
])('Family retains %s as evidence only and returns with the real exchanged turn', async (category, type) => {
  world = await fixture('agentx');
  const first = randomUUID(), other = randomUUID();
  world.state.unreachable = category === 'host_down';
  world.state.failure = { cause: category === 'unknown' ? 'unverified-fixture-private-code' : category, safeToRetry: true,
    holder: type && { type, kind: 'private-fixture-work-title', principal: 'private-fixture-holder' } };
  world.state.backupStream = true;
  world.state.guardianText = 'Le hibou fictif porte le foulard violet.';
  const original = 'De quelle couleur est le foulard du hibou fictif ?';
  const result = await world.send(original, first).expect(200);
  const speech = events(result).filter(event => event.type === 'delta').map(event => event.delta).join('');
  expect(speech).toBe(world.state.guardianText);
  expect(done(result).reply.text).toBe(speech);
  expect(speech).not.toMatch(/private-fixture|unverified-fixture|synthetic-guardian|127\.0\.0/);
  const row = await conversations.getTurn({ sessionId: world.session.sessionId, traceId: first });
  expect(row.toolEvidence.conversationRelay).toMatchObject({ handoffCategory: category, completed: true });
  expect(row.inputText).toBe(original);
  expect(row.replyText).toBe(speech);
  await conversations.createSession({ sessionId: other, packId: world.session.packId, scopeId: world.session.scopeId,
    backend: 'agentx', modeId: world.session.modeId, status: 'active' });
  await conversations.recordTurn({ sessionId: other, packId: world.session.packId, scopeId: world.session.scopeId, modeId: world.session.modeId,
    traceId: randomUUID(), inputText: original, replyText: 'Foulard orange autre session INTERDIT.', outcome: 'completed', toolEvidence: row.toolEvidence });
  await conversations.recordTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId, modeId: world.session.modeId,
    traceId: randomUUID(), inputText: 'Un aparté fictif.', replyText: '', outcome: 'failed' });
  world.state.busy = false;
  await world.send('Rappelle-moi la couleur de son foulard.').expect(200);
  const selected = world.state.inference.at(-1);
  expect(selected.model).toBe('synthetic-main');
  const payload = JSON.stringify(selected.messages);
  expect(payload).toContain(original);
  expect(payload).toContain(world.state.guardianText);
  expect(payload).toContain(`[Core handoff category at that turn: ${category};`);
  expect(payload).not.toMatch(/INTERDIT|private-fixture|unverified-fixture|127\.0\.0|"hostKey"/);
});

test('returning compact Family primary sees the prior exchange in dialogue and its verified handoff evidence', async () => {
  world = await fixture('agentx');
  const original = 'Quel objet le hibou tient-il dans cette histoire fictive ?';
  const answer = 'Le hibou tient un parapluie en papier violet.';
  world.state.backupStream = true; world.state.guardianText = answer;
  await world.send(original).expect(200);
  world.state.busy = false;
  await world.send('Parlons du jardin maintenant.').expect(200);
  await world.send('Explique le bruit du vent.').expect(200);
  world.env.HOUSEHOLD_SPOKEN_HOST = 'agentx-primary';
  world.env.HOUSEHOLD_THINKER_HOST = 'synthetic-need-not-start';
  world.env.HOUSEHOLD_SPOKEN_RELAY_HOST = 'guardian';
  const current = 'Et que tenait le hibou dans les pattes ?';
  const response = await world.send(current).expect(200);
  expect(done(response).tools.spokenDialogue).toBe('direct');
  const compact = world.state.inference.at(-1);
  expect(compact.model).toBe('synthetic-main');
  expect(compact.format.properties.mode.enum).toEqual(['parler', 'consulter']);
  const dialogue = compact.messages.slice(1, -1).map(row => row.content).join(' ');
  expect(dialogue).toContain(original);
  expect(dialogue).toContain(answer);
  expect(dialogue).toContain('Core handoff category at that turn: inference_active');
  expect(dialogue).toContain('playback unverified');
  expect(dialogue).not.toContain('hostKey');
  expect(JSON.stringify(compact.messages).split(answer)).toHaveLength(2);
  const final = compact.messages.at(-1).content;
  expect(final.endsWith(current)).toBe(true);
  expect(final.length).toBeLessThanOrEqual(7000);
});

test('Family can supply more than nine short exchanges to direct speech and its guardian', async () => {
  world = await fixture('agentx');
  world.env.HOUSEHOLD_SPOKEN_HOST = 'agentx-primary';
  world.env.HOUSEHOLD_THINKER_HOST = 'synthetic-need-not-start';
  world.env.HOUSEHOLD_SPOKEN_RELAY_HOST = 'guardian';
  const exchanges = Array.from({ length: 12 }, (_, number) => ({
    inputText: 'Question fictive ' + number,
    replyText: 'Réponse fictive ' + number
  }));
  for (const exchange of exchanges) {
    await conversations.recordTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId,
      modeId: world.session.modeId, traceId: randomUUID(), outcome: 'completed', ...exchange });
  }

  world.state.busy = false;
  const first = 'Reviens au début de notre discussion.';
  const response = await world.send(first).expect(200);
  expect(done(response).tools.spokenDialogue).toBe('direct');
  const dialogue = exchanges.flatMap(({ inputText, replyText }) => [
    { role: 'user', content: inputText }, { role: 'assistant', content: replyText }
  ]);
  expect(world.state.inference.at(-1).messages.slice(1, -1)).toEqual(dialogue);

  world.state.busy = true;
  const followup = 'Et qu’est-ce qu’on disait à ce sujet ?';
  const next = await world.send(followup).expect(200);
  expect(done(next).tools.conversationRelay).toMatchObject({ role: 'relay', completed: true });
  expect(world.state.inference.at(-1).format).toBeUndefined();
  expect(world.state.inference.at(-1).messages.slice(1)).toEqual([
    ...dialogue,
    { role: 'user', content: first },
    { role: 'assistant', content: 'Le principal a repris.' },
    { role: 'user', content: followup }
  ]);
});

test('over-budget compact handoff falls back to one full-context call without clipping the exchanged dialogue', async () => {
  world = await fixture('agentx');
  const { fingerprint } = require('../../src/services/conversations/relayContext');
  const records = [];
  for (let i = 1; i <= 2; i++) {
    const input = 'Question fictive avec un numéro ' + i;
    const reply = 'Réponse synthétique ' + i + ' : ' + 'mot '.repeat(920) + 'fin vérifiable ' + i;
    await conversations.recordTurn({ sessionId: world.session.sessionId, packId: world.session.packId, scopeId: world.session.scopeId,
      modeId: world.session.modeId, traceId: randomUUID(), inputText: input, replyText: reply, outcome: 'completed',
      toolEvidence: { conversationRelay: { authority: 'core.conversation-continuity', role: 'relay', completed: true,
        model: 'synthetic-guardian', hostKey: 'guardian', requestSha256: fingerprint(input), handoffCategory: 'maintenance_active' } } });
    records.push({ input, reply });
  }
  world.state.busy = false;
  await world.send('Un autre sujet fictif.').expect(200);
  await world.send('Une deuxième courte discussion.').expect(200);
  world.env.HOUSEHOLD_SPOKEN_HOST = 'agentx-primary';
  world.env.HOUSEHOLD_THINKER_HOST = 'synthetic-thinker';
  world.env.HOUSEHOLD_SPOKEN_RELAY_HOST = 'guardian';
  const spoken = require('../../surfaces/household/spoken-consultation');
  const pin = jest.spyOn(spoken, 'pinned').mockResolvedValue({ hostUrl: PRIMARY, model: 'synthetic-thinker', contextSize: 32768 });
  try {
    const before = world.state.inference.length, question = 'Reviens aux réponses du gardien.';
    const response = await world.send(question).expect(200);
    const calls = world.state.inference.slice(before);
    expect(done(response).tools.spokenDialogue).toBe('consulted');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('synthetic-thinker');
    expect(calls[0].format).toBeUndefined();
    const last = calls[0].messages.at(-1).content;
    const history = calls[0].messages.slice(1, -1).map(message => message.content);
    for (const record of records) {
      expect(history).toContain(record.input);
      expect(history.some(value => value.endsWith(record.reply))).toBe(true);
      expect(last).not.toContain(record.reply);
    }
    expect(last.endsWith(question)).toBe(true);
  } finally { pin.mockRestore(); }
});

test('Family voice with a local timer uses only its configured guardian and returns to the primary', async () => {
  world = await fixture('agentx', true, { kitchenTimer: {} });
  Object.assign(world.env, { HOUSEHOLD_SPOKEN_HOST: 'agentx-primary', HOUSEHOLD_THINKER_HOST: 'primary',
    HOUSEHOLD_SPOKEN_RELAY_HOST: 'vocal' });
  world.state.relayHosts = ['guardian', 'vocal'];
  const voice = done(await world.send('Raconte une blague.').expect(200));
  expect(voice.tools.conversationRelay).toMatchObject({ hostKey: 'vocal', completed: true });
  expect(world.state.inference[0].format).toBeUndefined();
  const typed = done(await world.send('Explique les nuages.', randomUUID(), 'text').expect(200));
  expect(typed.tools.conversationRelay.hostKey).toBe('guardian');
  world.state.relayHosts = ['guardian'];
  const unavailable = done(await world.send('Une autre blague ?').expect(200));
  expect(unavailable.tools.conversationContinuity.state).toBe('status_only');
  world.state.busy = false;
  const returned = done(await world.send('Continuons.').expect(200));
  expect(returned.reply.text).toBe('Réponse du principal.');
  expect(world.state.inference.map(input => input.model)).toEqual([
    'synthetic-main', 'synthetic-guardian', 'synthetic-main', 'synthetic-guardian', 'synthetic-main', 'synthetic-main'
  ]);
});

test.each([false, true])('voice goes straight to the answer across relay, return and a new relay (personal=%s)', async personal => {
  world = await fixture('agentx', true, { personal });
  world.state.unreachable = personal;
  world.env.HOUSEHOLD_RELAY_GREETING_FR = 'Old greeting must not be spoken.';
  world.state.backupStream = true;
  const text = response => events(response).filter(event => event.type === 'delta').map(event => event.delta).join('');
  const turns = [];
  turns.push(text(await world.send('Explique les nuages.').expect(200)));
  turns.push(text(await world.send('Pourquoi les nuages changent-ils de forme ?').expect(200)));
  world.state.busy = false;
  turns.push(text(await world.send('On continue avec les nuages.').expect(200)));
  world.state.busy = true;
  turns.push(text(await world.send('Encore une explication ?').expect(200)));
  expect(turns.map(value => (value.match(/Le gardien prend le relais/g) || []).length)).toEqual([0, 0, 0, 0]);
  expect(turns.join(' ')).not.toContain('Old greeting must not be spoken.');
  expect(turns).toEqual(['Je peux continuer la discussion.', 'Je peux continuer la discussion.', 'Réponse du principal.', 'Je peux continuer la discussion.']);
});


test('Family answers a direct activity question from the matched principal without model calls', async () => {
  world = await fixture('agentx');
  world.state.currentActivity = 'benchmark_reserved';
  const reply = await world.send('À quoi Big Brain est-il occupé ?').expect(200);
  const answer = 'Big Brain est réservé pour un test de modèle.';
  expect(world.state.observedHost).toBe(PRIMARY);
  expect(done(reply).reply.text).toBe(answer);
  expect(events(reply).filter(event => event.type === 'delta').map(event => event.delta).join('')).toBe(answer);
  expect(done(reply).tools).toMatchObject({ status: 'not_run', conversationContinuity: { reason: 'family_activity' } });
  world.state.currentActivity = 'private-job-title';
  const unknown = await world.send('Big Brain fait quoi ?').expect(200);
  expect(done(unknown).reply.text).toBe('Je ne peux pas confirmer ce que fait Big Brain.');
  expect(world.state.inference).toHaveLength(0);
});

test('a verified reservation explains a limitation without introducing an ordinary answer', async () => {
  world = await fixture('agentx');
  world.state.currentActivity = 'image_reserved';
  world.state.failure = { cause: 'admission_conflict_unclassified', safeToRetry: true, holder: null };
  const reply = await world.send('Explique les marées.').expect(200);
  expect(done(reply).reply.text).toBe('Je peux continuer la discussion.');
  expect(done(reply).tools.conversationRelay).toMatchObject({ handoffCategory: 'image_reserved',
    primaryRefusal: { cause: 'admission_conflict_unclassified' } });
  world.state.backup = false;
  const blocked = await world.send('Et la Lune ?').expect(200);
  expect(done(blocked).reply.text).toBe('Big Brain est réservé pour la création d’une image. Réessaie dans un instant.');
});

test('a busy native relay cannot promise engineering writes or access to absent dialogue', async () => {
  world = await fixture('hermes', true);
  world.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = 'true';
  const id = randomUUID();
  const active = world.send('Vérifie les départs.', id, 'voice').then(value => value);
  await until(() => world.state.releases.length > 0);
  try {
    const detached = await request(world.app).post(`/sessions/${world.session.sessionId}/interrupt`).send({ turnId: id }).expect(200);
    expect(detached.body.data.detached).toBe(true);
    await active;
    for (const [input, reason, expected] of [
      ['D’accord, tu peux ouvrir des cartes dans le Pipeline pour les tests.', 'relay_write_unavailable', /aucun billet/i],
      ['Relis notre échange.', 'relay_history_unavailable', /quel sujet/i]
    ]) {
      const turn = await world.send(input, randomUUID(), 'voice').expect(200);
      expect(done(turn).reply.text).toMatch(expected);
      expect(done(turn).tools).toMatchObject({ status: 'not_run', receipts: [], conversationContinuity: { reason } });
      expect(events(turn).filter(e => e.type === 'delta').map(e => e.delta).join('')).toBe(done(turn).reply.text);
    }
    expect(world.state.inference).toHaveLength(0);
    expect(world.state.runs).toHaveLength(1);
  } finally {
    world.release();
    await until(async () => (await conversations.getTurn({ sessionId: world.session.sessionId, traceId: id }))?.outcome === 'completed');
  }
});
