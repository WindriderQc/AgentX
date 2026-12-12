/* Engine selection is scoped to the surface; credentials never enter the browser. */
window.ConversationEngines = {
  available(runtime, family) {
    if (runtime?.protectedSourcesLocalOnly) return ['agentx'];
    return [runtime?.openclawConfigured !== false && 'openclaw', 'agentx', !family && runtime?.hermesConfigured === true && 'hermes', !family && runtime?.opencodeConfigured === true && 'opencode'].filter(Boolean);
  },
  choose(runtime, family, preferred) {
    const available = this.available(runtime, family);
    return [preferred, runtime?.defaultBackend, 'openclaw', 'agentx', 'opencode'].find(value => available.includes(value));
  },
  sourceNotice(runtime, backend) {
    return runtime?.nativeExplicitInputOnly && !runtime?.protectedSourcesLocalOnly && ['hermes', 'openclaw'].includes(backend)
      ? `Pour ses réponses, ${this.label(backend)} reçoit le texte saisi ou la transcription de votre voix et peut utiliser son propre historique. Les sources de Core restent locales.` : '';
  },
  label(backend) { return ({ hermes: 'Hermes', openclaw: 'OpenClaw', agentx: 'AgentX / Ollama', opencode: 'OpenCode' })[backend] || 'Conversation engine'; },
  toolStatus(evidence) {
    const receipts = evidence?.receipts || [];
    if (evidence?.status === 'not_run') return 'Message automatique · aucun modèle ni outil n’a rédigé cet avis.';
    if (evidence?.status === 'not_supported' && !receipts.length) return 'Cette réponse utilise le contexte fourni, sans appel d’outil.';
    if (evidence?.status === 'unavailable') return 'Les résultats des outils ne sont pas disponibles pour le moment.';
    return receipts.map(receipt => receipt.tool + (receipt.status === 'failed' ? ' · échec'
      : ['verified', 'completed'].includes(receipt.status) ? ' · résultat reçu'
        : receipt.observed ? ' · appel observé, résultat non vérifié' : ' · résultat indisponible')).join(' · ');
  },
  observed(data) {
    const backend = data?.routing?.backend;
    const source = data?.routing?.source || data?.routingSource;
    const engine = backend || (typeof source === 'string' && source.startsWith('hermes/') ? 'hermes' : null);
    const value = typeof data?.model === 'string' ? data.model : data?.model?.model;
    const model = typeof value === 'string' ? value.slice(0, 160) : '';
    if (model === 'agentx-status') return 'Message automatique d’AgentX';
    return engine ? this.label(engine) + (model ? ' · ' + model : '') : '';
  }
};
/* One browser conversation: shared persona, existing household session, local mic. */
window.mountConversation = async function ({ app, api, esc, space = 'personal', autoStart = true }) {
  const P = PersonaPresentation, engines = window.ConversationEngines;
  const family = space === 'family', profileTest = window.AgentXPlaygroundProfileReceipt;
  if (profileTest?.scope === space) autoStart = false;
  const framed = family || space === 'personal';
  const defaultListening = family ? 'wake' : 'open';
  const listeningKey = 'household.space.' + space + '.listening';
  const sessionBase = '/api/voice-personas/' + (family ? 'family' : 'private') + '/sessions';
  const [{ personas: catalog, runtime }, agentCatalog, screenCatalog] = await Promise.all([api('/api/voice-personas/catalog'),
    family ? Promise.resolve({ agents: [{ id: 'family', name: 'Nestor Family' }] }) : api('/api/voice-personas/private/agents').catch(() => null),
    api('/api/voice-personas/' + (family ? 'family' : 'private') + '/screen-pages').catch(() => null)]);
  if (screenCatalog) window.AgentXScreenPages?.configure(screenCatalog.destinations);
  const personas = family ? catalog.filter(p => p.id === 'nestor') : catalog;
  const agents = agentCatalog?.agents?.length ? agentCatalog.agents : [{ id: 'main', name: 'Main', personalNotes: true }];
  if (!personas?.length) throw new Error('No style is available. Choose one in Prompts.');
  app.innerHTML = `<section class="conversation-shell"${family ? ' data-family-conversation' : ''}>
    <header class="conversation-heading ax-head"><h1 class="ax-head__title">With Nestor.</h1><div class="ax-head__meta"><p class="ax-head__eyebrow">${family ? 'Nestor · Family' : 'Super Dad · Personal'}</p><p class="ax-head__sub" id="conversationListeningHint">${family ? "Say “Hey/Eille/Oh/Ah/Yo Nestor”, then speak naturally." : "Open conversation: speak freely while the mic is on."}</p></div></header>
    <nav class="conversation-toolbar" aria-label="Conversation actions">
      <button id="conversationSettingsToggle" class="button space-settings-toggle" type="button" aria-expanded="false" aria-controls="conversationSettings"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg><span>Settings</span><span id="conversationSettingsSummary" class="space-settings-summary"></span><svg class="space-settings-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
      <button id="conversationNew" class="button" type="button">New conversation</button>${family ? '' : '<div id="conversationAgentQuick"></div>'}
      <button id="conversationHistoryToggle" class="button" type="button" aria-expanded="false" aria-controls="conversationHistory">Recent</button>
    </nav>
    <section id="conversationSettings" class="conversation-settings space-settings" aria-label="Space settings" hidden>
      <div class="ss-group" aria-labelledby="ssModes"><h2 id="ssModes" class="ss-title">Modes</h2>
        <div class="ss-grid">
        <div class="ss-row" id="conversationModelRow"${family ? ' hidden' : ''}><div class="ss-text"><span class="ss-label">Model</span><span id="conversationModelHint" class="ss-hint" role="status">Used by the next conversation.</span><span id="conversationOpenStatus" class="ss-hint ss-live" role="status" hidden></span></div>
          <label class="ss-switch ss-two"><span>Standard</span><input id="conversationOpen" type="checkbox" role="switch" aria-label="Abliterated model"><i aria-hidden="true"></i><span>Abliterated</span></label></div>
        <div class="ss-row"><div class="ss-text"><span class="ss-label">Language</span><span class="ss-hint">Speech, recognition and greetings.</span></div>
          <fieldset id="conversationLanguage" class="ss-segmented"><legend class="sr-only">Language</legend><label><input type="radio" name="conversationLanguage" value="auto" checked><span>Auto</span></label><label><input type="radio" name="conversationLanguage" value="fr"><span>Français</span></label><label><input type="radio" name="conversationLanguage" value="en"><span>English</span></label></fieldset></div>
        <div class="ss-row"><div class="ss-text"><span class="ss-label">Listening</span><span id="conversationWakeHint" class="ss-hint"></span></div>
          <label class="ss-switch ss-two"><span>Open mic</span><input id="conversationWake" type="checkbox" role="switch" aria-label="Wait for Hey Nestor"><i aria-hidden="true"></i><span>“Hey Nestor”</span></label></div>
        <div class="ss-row"><div class="ss-text"><span class="ss-label">Interrupt by speaking</span><span class="ss-hint">Talking over a reply stops its playback.</span></div>
          <label class="ss-switch"><input id="conversationInterrupt" type="checkbox" role="switch" aria-label="Interrupt by speaking"><i aria-hidden="true"></i></label></div>
        ${family ? '' : `<div class="ss-row"><div class="ss-text"><label class="ss-label" for="conversationEphemeral">Conversation éphémère</label><span class="ss-hint">Pour les prochains échanges.</span></div>
          <label class="ss-switch"><input id="conversationEphemeral" type="checkbox" role="switch" aria-describedby="conversationPrivacyNotice"><i aria-hidden="true"></i></label></div>
          <p id="conversationPrivacyNotice" class="ss-hint" role="status"></p><button id="conversationPrivacyDirect" type="button" class="button" hidden>Utiliser Ollama direct pour l’éphémère</button>`}
        </div>
      </div>
      <div class="ss-group" id="conversationWho" aria-labelledby="ssWho"${family ? ' hidden' : ''}><h2 id="ssWho" class="ss-title">Who answers <small>set when a conversation starts</small></h2>
        <div id="conversationLocked" class="ss-lock" role="status" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg><span id="conversationLockedText"></span><button id="conversationLockedNew" class="ss-link" type="button">New conversation</button></div>
        <div class="ss-fields">
          <label class="ss-field">Engine<select id="conversationBackend" aria-describedby="conversationNativeSourceNotice"><option value="openclaw" ${runtime?.openclawConfigured === false || runtime?.protectedSourcesLocalOnly ? 'disabled' : ''}>OpenClaw</option><option value="agentx">AgentX / Ollama</option>${!family && runtime?.hermesConfigured === true ? `<option value="hermes"${runtime?.protectedSourcesLocalOnly ? ' disabled' : ''}>Hermes</option>` : ''}${!family && runtime?.opencodeConfigured === true ? `<option value="opencode"${runtime?.protectedSourcesLocalOnly ? ' disabled' : ''}>OpenCode</option>` : ''}</select></label>
          <label class="ss-field" id="conversationNativeAgent">Member<select id="conversationAgent">${agents.map(agent => `<option value="${esc(agent.id)}" ${agent.id === 'main' ? 'selected' : ''}>${esc(agent.name)}</option>`).join('')}</select></label>
          <label class="ss-field" id="conversationPersonaField">Style<select id="conversationPersona">${personas.map(p => `<option value="${esc(p.id)}" ${p.id === 'nestor' ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        </div>
        <p class="ss-note"><span id="personaDescription"></span> <span id="conversationAgentDescription"></span></p>
      </div>
      ${family ? '<div id="conversationCameraSettings" class="ss-group" aria-labelledby="ssCamera"><h2 id="ssCamera" class="ss-title">Regard caméra</h2></div>' : ''}
      <nav class="ss-links" aria-label="Related settings">
        <button id="conversationWorkshop" class="ss-link" type="button">Voice workshop<small>mic, voices, diagnostics</small></button>
        ${family ? '' : `<button id="conversationPerformance" class="ss-link" type="button">Context and performance<small>what Core adds</small></button>
        <a class="ss-link" href="/dad/memories">My memories<small>personal notes</small></a>
        <a class="ss-link" href="/api/openclaw/control-launch/chat" target="_blank" rel="noopener">OpenClaw members<small>tools, native memory</small></a>`}
      </nav>
      <p id="conversationPreferencesStatus" class="ss-hint" role="status"></p>
    </section>
    ${family ? '' : '<nav id="conversationTeam" class="conversation-team" aria-label="Team" hidden></nav>'}
    <section id="conversationHistory" class="conversation-history" aria-label="Recent conversations" hidden>
      <div class="conversation-history-heading"><h2>Resume a conversation</h2><button id="conversationHistoryClose" class="button" type="button">Close</button></div>
      <div id="conversationRecent" class="conversation-recent" aria-live="polite"></div>
      ${family ? '' : '<a href="/dad/memories" class="conversation-native">My memories</a>'}
    </section>
    <section id="conversationRecap" class="conversation-recap" aria-label="Conversation recap" hidden></section>
    <div class="conversation-layout"><section class="conversation-stage" aria-label="Conversation"><div class="conversation-cockpit${family ? ' conversation-cockpit-family' : ''}">
      <div class="conversation-live"><div id="conversationPresence" class="conversation-presence" data-state="idle" aria-hidden="true"><span id="conversationInitial">N</span></div>
      ${family ? '' : '<div id="nestorProgress" class="nestor-progress-host" hidden></div>'}
      <p id="conversationStatus" class="conversation-status" role="status" aria-live="polite">Getting ready…</p><p id="conversationNativeSourceNotice" class="muted" role="status" hidden></p><p id="conversationVoiceNotice" class="muted" role="status" hidden></p>
      <p id="conversationBrowserSttIndicator" class="conversation-browser-stt" hidden></p><section id="conversationBrowserSttNotice" class="conversation-audio" aria-label="Browser speech recognition" role="alert" hidden></section>
      <div class="conversation-actions"><button id="conversationStart" type="button" class="button primary" hidden disabled>Turn on the microphone</button></div>
      ${family ? '' : '<p id="conversationWorkflowSignal" class="conversation-workflow-signal" aria-label="Current workflow summary"></p>'}</div><div class="conversation-dialogue">
      <section id="conversationVisual" class="conversation-board conversation-visual" aria-label="Images" hidden></section>
      <div id="conversationResume" class="conversation-resume" role="region" aria-label="Resume" hidden></div>
      ${family ? '' : '<section id="conversationWork" class="conversation-work" aria-label="Nestor’s requests and results" aria-live="polite" hidden></section>'}
      <div id="conversationTranscript" class="conversation-transcript" role="log" aria-label="Messages" aria-live="polite"><p class="empty">Our conversation will appear here.</p></div>
      <section id="conversationBoard" class="conversation-board" aria-label="On screen" hidden></section>
      <section id="conversationBrain" class="conversation-board conversation-brain" aria-label="Leads" hidden></section>
      <details id="conversationPersonalContext" class="personal-context" hidden></details>
      <section id="conversationTools" class="conversation-audio" aria-label="Tools and actions" hidden>
        <p id="conversationToolsStatus" role="status"></p>
        <details><summary>Détails techniques</summary><pre id="conversationToolsReceipt"></pre></details>
      </section>
      <form id="conversationText" class="conversation-text"><label class="sr-only" for="conversationMessage">Message</label><textarea id="conversationMessage" rows="2" placeholder="Write a message…" required maxlength="4000"></textarea><button class="button" type="submit">Send</button></form>
      ${family ? '' : '<details class="conversation-attachments"><summary>Attach an image or document</summary><label class="sr-only" for="conversationFiles">Attachments</label><input id="conversationFiles" type="file" multiple accept="image/png,image/jpeg,.txt,.md,.csv,.json,.pdf"><p class="muted">Up to 3 files · JPEG or PNG photos up to 50 MB (Nestor receives a reduced copy; the original is archived) · text or text PDF up to 2 MB (20 pages, 24,000 characters maximum). Add a message to send them.</p><div id="conversationDraftFiles" aria-live="polite"></div></details>'}
      <p id="conversationExecution" class="conversation-context muted" role="status" hidden></p><p id="conversationAgentContext" class="conversation-context muted"></p>
    </div>${family ? '' : '<details id="conversationPipeline" class="conversation-pipeline" open><summary>Request pipeline <small>each step of Nestor’s turn</small></summary><section id="conversationWorkflow" aria-label="Nestor component workflow"></section></details>'}</div></section></div></section>`;
  const el = id => document.getElementById(id);
  const composer = window.ConversationComposer.mount({ input: el('conversationMessage'), form: el('conversationText'), family });
  // Language is a two-button choice; the rest of the page reads it like a field.
  const languageField = el('conversationLanguage');
  const language = {
    get value() { return languageField.querySelector('input:checked')?.value || 'auto'; },
    set value(next) { const input = languageField.querySelector(`input[value="${P.profile({ language: next }).language}"]`); if (input) input.checked = true; },
    get disabled() { return languageField.disabled; }, set disabled(value) { languageField.disabled = value; },
    set title(value) { languageField.title = value; },
    set onchange(handler) { languageField.onchange = handler; },
    addEventListener: (...args) => languageField.addEventListener(...args)
  };
  const kitchenTimer = window.FamilyKitchenTimer?.mount({ host: app, api, getLanguage: () => language.value, surface: family ? 'family' : 'personal' });
  // Shown, never spoken (#167): secrets exist only in the private space.
  const board = window.DisplayBoard.createScreen({ text: el('conversationBoard'), visual: el('conversationVisual') }, { secrets: !family, space: family ? 'family' : 'personal', getLanguage: () => language.value });
  const companion = family ? null : window.NestorPresentationCompanion?.create({ host: app.querySelector('.conversation-live'),
    board, api, base: sessionBase, getSession: () => conversation.session });
  // "Agrandis", "ferme", "suivant"… act on Nestor's content workspace without a turn. Famille has no such workspace.
  const screenWords = family ? null : window.NestorScreenCommandsEditor?.mount({ host: app.querySelector('.page-presentation-actions'), api });
  let idlePhotos = null;
  const screenCommand = family ? null : window.NestorScreenCommands?.handler(board, { phrases: () => screenWords?.phrases() || [] });
  // The avatar dock paces a math picture to Nestor's first word; the Images zone draws it.
  // Shown live: in the avatar's interactive scene Nestor steps aside and that zone comes first.
  const show = block => {
    companion?.explicit();
    if (!board.add(block)) return;
    el('conversationVisual').closest('.conversation-stage').dataset.shown = ['page', 'image', 'scene', 'math'].includes(block.kind) ? 'visual' : 'text';
    activity('show');
  };
  // A math card remembers which saved turn showed it, so its released sliders are kept
  // with that turn in Core (#1270) and come back when the conversation is reopened anywhere.
  const mathCard = (block, session, turnId) => (block?.kind === 'math' && block.id && turnId && session?.sessionId && !session.ephemeral
    ? { ...block, saved: { sessionId: session.sessionId, turnId } } : block);
  const saveMathValues = async (saved, blockId, values) => {
    const url = `${sessionBase}/${encodeURIComponent(saved.sessionId)}/math-values`;
    // The turn is recorded just before its reply ends: a slider released earlier waits for it.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await fetch(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId: saved.turnId, blockId, values }) }).catch(() => null);
      if (response?.status !== 409) return;
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  };
  const mathSaves = new WeakMap();
  // On this mount's layout, so a page entered again never sends the same release twice.
  app.querySelector('.conversation-layout').addEventListener('math-plot-commit', event => {
    const card = event.target.closest?.('.display-block'), block = card?._displayBlock;
    if (!block?.saved || !event.detail?.values) return;
    // A card's releases are sent in order, one save at a time.
    const queued = mathSaves.get(card);
    const next = (queued || Promise.resolve()).then(() => saveMathValues(block.saved, block.id, event.detail.values));
    mathSaves.set(card, next.catch(() => {}));
  });
  const pagePicker = family ? null : window.NestorScreenPicker.mount({ host: app.querySelector('.conversation-toolbar'), onShow: show });
  window.addEventListener('nestor-review-destination', event => { if (!family && event.detail) show(event.detail); });
  const clearBoard = () => { companion?.reset(); board.clear(); window.IllustratedFrame?.clear(); activity('clear'); };
  window.addEventListener('persona-scene', event => {
    const detail = event.detail || {};
    if (detail.space === (family ? 'family' : 'personal') && detail.scene) show({ key: 'scene', kind: 'scene', title: detail.caption || '', scene: detail.scene });
  });
  const backendPicker = el('conversationBackend');
  backendPicker.value = engines.choose(runtime, family);
  const agentPicker = el('conversationAgent');
  agentPicker.disabled = family || !agentCatalog;
  if (family) agentPicker.value = 'family';
  const selectedAgent = () => agents.find(agent => agent.id === agentPicker.value) || agents[0];
  const team = family ? [] : ConversationTeam.members(personas, agents);
  const picker = el('conversationPersona'), open = el('conversationOpen');
  const privacyChoice = window.ConversationPrivacy.create();
  let privacyBackend = null;
  const transcript = el('conversationTranscript');
  const diagnosticFlow = family ? null : el('conversationWorkflow');
  const fallbackSettings = document.createElement('div');
  const wake = el('conversationWake');
  wake.checked = family;
  const progress = family ? null : NestorProgress.create({ host: el('nestorProgress'), getLanguage: () => language.value });
  const workflow = family ? null : NestorWorkflow.create({ host: diagnosticFlow, signal: el('conversationWorkflowSignal'), trails: transcript, onSnapshot: view => { progress.update(view); activity('work', { data: view }); } });
  // The background brain (#169): tapping a suggestion asks it; a remark is spoken at a pause
  // when the voice conversation is listening, otherwise shown in the transcript.
  const brain = window.NestorBrain.create(el('conversationBrain'), { base: sessionBase,
    onAsk: question => { el('conversationMessage').value = question; el('conversationText').requestSubmit(); },
    onRevision: block => board.add(block),
    onInterject: async remark => {
      const spoken = await conversation.interject({ text: remark.text });
      transcript.querySelector('.empty')?.remove();
      const row = document.createElement('div'); row.className = 'conversation-message assistant interjection';
      const label = document.createElement('small'); label.className = 'interjection-label';
      label.textContent = spoken ? 'Brain remark · spoken' : 'Brain remark · shown only (Nestor was not speaking then)';
      row.dataset.spoken = String(spoken); row.append(label, document.createTextNode(remark.text)); transcript.append(row); transcript.scrollTop = transcript.scrollHeight;
      return spoken === true;
    } });
  const work = family ? null : NestorWork.create({ host: el('conversationWork'), base: sessionBase, api,
    getConversation: () => conversation, getLanguage: () => language.value, maySpeak: () => !textBusy,
    onShow: block => show(block), onSnapshot: (id, data) => workflow.ingest(id, data), onPollError: id => workflow.pollFailure(id) });
  // The parent's private notes never mount in the family space, even hidden.
  const personalNotes = family ? { show() {} } : mountPersonalNotes({ host: document.createElement('details'), evidence: el('conversationPersonalContext'), api, esc });
  const selected = () => personas.find(p => p.id === picker.value) || personas[0];
  const blockedOpenMessage = 'The alternate model is unavailable. The inference host must be restored to continue.';
  const interruption = el('conversationInterrupt');
  let lastPlaybackMetrics = {}, latestVoiceTimings = {};
  const stopSound = () => { previewAbort?.abort(); previewAbort = null; };
  const replyReplay = family ? null : window.NestorReplyReplay?.create({
    host: transcript, base: sessionBase, api, getSession: () => conversation.session, getLanguage: () => language.value,
    mayPlay: () => !textBusy && !conversation.audio && ['paused', 'idle', 'error'].includes(conversation.state),
    beforePlay: stopSound,
    synthesize({ text, language: lang, speakerAgentId }, signal, after) {
      const session = conversation.session;
      const member = speakerAgentId && speakerAgentId !== session.agentId && team.find(row => row.agentId === speakerAgentId);
      const persona = member && personas.find(row => row.id === member.personaId);
      return synthesize(text, NestorSpeech.normalizeSpeechLanguage(lang) || 'fr',
        persona || session.persona || selected(), persona ? {} : session.voice || {}, signal, 'Replay', after);
    }
  });
  const stopPreview = () => { stopSound(); replyReplay?.stop(); };
  let enteringSpace = autoStart;
  let textBusy = false, partial = null, previewAbort = null, activeBrowserTurn = null, degradedReply = false, quickAgents;
  const drafts = family ? { hasFiles: () => false, render() {}, clear() {}, upload: async () => [] }
    : window.NestorConversationAttachments.mount({ el, api, base: sessionBase, busy: () => textBusy });
  const renderDraftFiles = () => drafts.render();
  const uploadDraftFiles = (session, signal) => drafts.upload(session, signal);
  const attachmentUrl = (sessionId, id) => `${sessionBase}/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}`;
  const interruptedTurns = new Set();
  const openHold = new HouseholdOpen.OpenHold(hold => {
    el('conversationOpenStatus').hidden = backendPicker.value === 'hermes' || !openHold.active && !openHold.restoreUntil;
    el('conversationOpenStatus').textContent = HouseholdOpen.describe(hold, openHold.active);
    const context = [hold?.hold?.numCtx && 'requested ' + hold.hold.numCtx, hold?.residentContextLength && 'loaded ' + hold.residentContextLength].filter(Boolean).join(', ');
    if (openHold.active && context) el('conversationOpenStatus').textContent += ' · Context ' + context + '.';
    summarize();
    if (openHold.active && hold?.phase === 'blocked') {
      el('conversationStatus').textContent = blockedOpenMessage;
    } else if (el('conversationStatus').textContent === blockedOpenMessage) {
      el('conversationStatus').textContent = stateLabel(conversation.state);
    }
  });
  let storage;
  try { storage = window.localStorage; } catch { /* preferences remain usable in memory */ }
  const voiceIntentKey = 'household.space.' + space + '.microphoneWanted';
  let microphoneWanted = false;
  try { microphoneWanted = !!storage && storage.getItem(voiceIntentKey) !== 'off'; } catch {}
  const rememberVoiceIntent = wanted => { microphoneWanted = wanted; try { storage?.setItem(voiceIntentKey, wanted ? 'on' : 'off'); } catch {} };
  let preferences = P.read(storage, catalog);
  const backendKey = 'household.space.' + space + '.backend';
  // The request pipeline sits under the conversation; its folded state is remembered.
  if (!family) {
    const pipeline = el('conversationPipeline'), pipelineKey = 'household.space.personal.pipeline';
    try { pipeline.open = storage?.getItem(pipelineKey) !== 'closed'; } catch {}
    pipeline.addEventListener('toggle', () => { try { storage?.setItem(pipelineKey, pipeline.open ? 'open' : 'closed'); } catch {} });
  }
  let preferredEngine;
  if (!family) { try { preferredEngine = storage?.getItem(backendKey); backendPicker.value = engines.choose(runtime, false, preferredEngine); } catch {} }
  try { const savedListening = storage?.getItem(listeningKey); wake.checked = (['wake', 'open'].includes(savedListening) ? savedListening : defaultListening) === 'wake'; } catch {}
  const describeListening = () => {
    el('conversationListeningHint').textContent = wake.checked ? 'Say “Hey/Eille/Oh/Ah/Yo Nestor”, then speak naturally.' : 'Open conversation: speak freely while the mic is on.';
    el('conversationWakeHint').textContent = wake.checked ? 'Say “Hey Nestor” to open listening until Pause.' : 'The microphone listens while it is on.';
    summarize();
  };
  // The closed Settings button still shows the modes in force.
  function summarize() {
    const parts = family || backendPicker.value === 'hermes' ? [] : [open.checked ? 'Abliterated' : 'Standard'];
    parts.push(wake.checked ? 'Hey Nestor' : 'Open mic', language.value.toUpperCase());
    if (!family && privacyChoice.snapshot().ephemeral) parts.push('Éphémère');
    el('conversationSettingsSummary').textContent = parts.join(' · ');
    el('conversationSettingsToggle').dataset.abliterated = String(!family && open.checked && backendPicker.value !== 'hermes');
  }
  // Settings disclosure also reveals the engine choice after starting afresh.
  window.ConversationSettings.mount({ panel: el('conversationSettings'), toggle: el('conversationSettingsToggle'),
    engine: backendPicker, personalApi: family ? null : api, newButton: el('conversationLockedNew'), startNew: () => el('conversationNew').click() });
  wake.onchange = () => { conversation.setWakeWord(wake.checked); try { storage?.setItem(listeningKey, wake.checked ? 'wake' : 'open'); } catch {} describeListening(); };
  describeListening();
  picker.value = family ? 'nestor' : preferences.personaId;
  if (!family) {
    // The saved agent, else the one whose own personality was saved: a team member's voice never sits on another agent.
    const known = (id) => (id && agents.some(agent => agent.id === id) ? id : null);
    agentPicker.value = known(preferences.agentId) || known(personas.find(p => p.id === picker.value)?.agentId) || agentPicker.value;
  }
  // Voice and appearance come from the member's persona (Agent Ops, Team); this page only picks who and in which style.
  const chosenVoice = () => P.chosenVoice(selected(), '', preferences.lastVoice);
  const savePreferences = () => {
    if (!family) { preferences.personaId = picker.value; preferences.agentId = agentPicker.value; }
    preferences.interruption = window.AgentXVoiceSettings.readInterruption(storage);
    preferences.profiles[picker.value] = P.profile({ ...preferences.profiles[picker.value], language: language.value });
    const saved = P.save(storage, preferences);
    el('conversationPreferencesStatus').textContent = saved ? '' : 'This browser cannot save these choices; they apply to this visit only.';
  };
  async function releaseOpen() {
    return openHold.release();
  }
  const selection = () => ({ wakeWord: wake.checked, backend: backendPicker.value, agentId: family ? 'family' : backendPicker.value === 'hermes' ? 'main' : selectedAgent().id, personaId: selected().id, personaVersion: selected().version,
    inference: { open: !family && backendPicker.value !== 'hermes' && open.checked }, voice: { presentation: chosenVoice(), selections: preferences.profiles[picker.value]?.selections || {} }, language: language.value,
    visual: null, interruption: interruption.checked, ...(!family && privacyChoice.snapshot()) });
  function renderPrivacy() {
    if (family) return;
    const choice = privacyChoice.snapshot(), backend = privacyBackend || conversation.session?.backend || backendPicker.value;
    el('conversationEphemeral').checked = choice.ephemeral;
    el('conversationPrivacyDirect').hidden = !choice.ephemeral || backend === 'agentx';
    el('conversationPrivacyNotice').textContent = (choice.ephemeral ? window.ConversationPrivacy.notice + ' ' : '')
      + (conversation.session?.ephemeral && !choice.ephemeral ? window.ConversationPrivacy.boundary : window.ConversationPrivacy.prior)
      + (choice.ephemeral && backend === 'agentx' ? ' Ollama direct utilise le contexte fourni et les actions d’affichage ; les outils natifs Hermes/OpenClaw ne sont pas exécutés.' : '')
      + (choice.ephemeral && backend !== 'agentx' ? ' Ce moteur conserve ses sessions natives. Choisis Ollama direct pour continuer en éphémère. Ollama direct utilise le routage AgentX et n’exécute pas les outils natifs Hermes/OpenClaw.' : '');
    summarize();
  }
  async function preparePrivacy(session, choice, signal) {
    if (family) return session;
    const target = choice.ephemeral ? choice.backend || session.backend : session.backend;
    if (Boolean(session.ephemeral) === choice.ephemeral && session.ephemeralExplicit === choice.ephemeralExplicit && target === session.backend) return session;
    const { backend: _backend, ...policy } = choice;
    const data = await api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/privacy`, {
      method: 'POST', signal, body: JSON.stringify({ ...policy, ...(target !== session.backend ? { backend: target } : {}) }) });
    signal.throwIfAborted(); backendPicker.value = data.session.backend;
    if (data.session.ephemeral) recap?.clear();
    if (data.contextReset) {
      clearBoard(); brain.reset(); work?.reset(); workflow?.reset(); recap?.clear(); personalNotes.show(null);
      const row = document.createElement('p'); row.className = 'muted'; row.textContent = window.ConversationPrivacy.boundary; transcript.append(row);
    }
    return data.session;
  }
  const requestPrivacy = () => { const choice = privacyChoice.snapshot(); return Object.freeze({ ...choice, ...(choice.ephemeral && privacyBackend ? { backend: privacyBackend } : {}) }); };
  // The team member answering this turn when it addressed one directly (#41); null for the conversation's agent.
  let turnSpeaker = null;
  const message = (role, text, interrupted = false, sound = null, attachments = [], speakerName = role === 'assistant' ? turnSpeaker?.name : '', turnId) => {
    transcript.querySelector('.empty')?.remove(); el('conversationResume').hidden = true;
    let row = role === 'assistant' ? partial : null;
    if (!row) { row = document.createElement('div'); row.className = `conversation-message ${role}`; transcript.append(row); }
    if (turnId) row.dataset.turn = turnId;
    const writtenTurn = role === 'assistant' && row._writtenTurn;
    row.textContent = role === 'assistant' && sound ? NestorSpeech.withoutMediaReferences(text) : text; partial = null;
    if (writtenTurn) WrittenReply.render(row, writtenTurn, { language: language.value });
    if (speakerName) row.dataset.speaker = speakerName; else delete row.dataset.speaker;
    if (role === 'assistant' && degradedReply) { row.dataset.degraded = 'true'; degradedReply = false; } // #135 fallback model
    attachments.forEach(attachment => {
      const link = document.createElement('a'); link.href = attachmentUrl(conversation.session.sessionId, attachment.id);
      link.target = '_blank'; link.rel = 'noopener'; link.className = 'conversation-attachment'; link.textContent = attachment.name;
      if (attachment.kind === 'image') {
        const preview = document.createElement('img'); preview.src = link.href; preview.alt = attachment.name; preview.loading = 'lazy'; link.prepend(preview);
      }
      row.append(link);
    });
    if (sound) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'button'; button.textContent = 'Play sound';
      button.onclick = async () => {
        if (previewAbort) { stopPreview(); return; }
        replyReplay?.stop(); conversation.stop(true); const abort = new AbortController(); previewAbort = abort; button.textContent = 'Stop sound';
        try { await P.preview(signal => NestorConversation.recording(sound, signal), abort.signal, sound.gain); }
        catch (error) { if (!abort.signal.aborted) el('conversationStatus').textContent = error.message; }
        finally { if (previewAbort === abort) previewAbort = null; button.textContent = 'Play sound'; }
      }; row.append(document.createElement('br'), button);
    }
    if (interrupted) { row.dataset.interrupted = 'true'; row.setAttribute('aria-label', 'Interrupted reply'); }
    if (role === 'assistant') window.AvatarDock?.current?.reply?.(String(text || ''));
    transcript.scrollTop = transcript.scrollHeight;
    return row;
  };
  async function createSession(prefs, signal) {
    recap?.clear();
    // A new session has no history: never leave an older transcript on screen beside it.
    if (transcript.querySelector('.conversation-message')) {
      transcript.innerHTML = '<p class="empty">Our conversation will appear here.</p>'; partial = null; clearBoard(); brain.reset();
    }
    const data = await api(sessionBase, { method: 'POST', signal,
      body: JSON.stringify({ ...prefs, packId: family ? 'kidx_nestor' : 'personal_operator', scopeId: family ? 'family' : 'personal', ...(family ? { modeId: 'family' } : {}), label: selected().name }) });
    preferences.lastVoice = prefs.voice.presentation; savePreferences();
    if (prefs.inference.open) {
      if (signal.aborted) return data.session;
      await openHold.start();
      if (signal.aborted) await releaseOpen();
    }
    if (!data.session.ephemeral) { workflow?.follow(data.session.sessionId); work?.follow(data.session.sessionId); }
    return data.session;
  }
  const activityAnnouncements = AgentActivity.createAnnouncements();
  async function streamedTurn(session, text, signal, onDelta = () => {}, { turnId, attachmentIds, onNotice, onReaction, onSayEnd, requestPolicy = requestPrivacy() } = {}) {
    session = await preparePrivacy(session, requestPolicy, signal);
    signal.throwIfAborted(); conversation.session = session; describe();
    const preference = language.value;
    const turnLanguage = NestorSpeech.turnSpeechLanguage(text, '', preference, session.defaultLanguage);
    turnId ||= crypto.randomUUID();
    const presentationCompanion = companion?.begin(session, turnId) === true;
    personalNotes.show(null);
    activeBrowserTurn = turnId; activity('turn'); brain.cancel(); turnSpeaker = null;
    // The message that starts this turn was just added: its path is drawn under it.
    if (workflow) { const asked = [...transcript.querySelectorAll('.conversation-message.user:not([data-turn])')].at(-1); if (asked) asked.dataset.turn = turnId; }
    workflow?.begin(session.sessionId, turnId, textBusy ? 'text' : 'voice');
    const writing = ConversationWritten.stream(), presentedPages = new Set();
    const current = () => !signal.aborted && !interruptedTurns.has(turnId)
      && activeBrowserTurn === turnId && conversation.session?.sessionId === session.sessionId;
    const showExplicitImage = block => current() && family && !session.ephemeral
      && ConversationImages.addExplicit(`${sessionBase}/${encodeURIComponent(session.sessionId)}`, block, board, show);
    const showWritten = turn => {
      if (!current()) return;
      if (!partial) { partial = document.createElement('div'); partial.className = 'conversation-message assistant'; partial.dataset.turn = turnId; transcript.append(partial); }
      WrittenReply.render(partial, turn, { language: turnLanguage }); transcript.scrollTop = transcript.scrollHeight;
    };
    const showPageBlocks = blocks => {
      if (!current()) return;
      for (const block of blocks || []) {
        if (block.kind !== 'page' || presentedPages.has(block.body)) continue;
        presentedPages.add(block.body);
        show(block);
      }
    };
    const recoverReply = async () => {
      const pages = window.AgentXScreenPages?.PAGES;
      if (family || session.ephemeral || session.backend !== 'hermes' || !(pages?.['home-assistant-panel'] || pages?.ecosystem) || !current()) return null;
      const url = `${sessionBase}/${encodeURIComponent(session.sessionId)}/history?turnId=${encodeURIComponent(turnId)}`;
      const recoverySignal = AbortSignal.any([signal, AbortSignal.timeout(65000)]);
      el('conversationStatus').textContent = turnLanguage === 'en' ? 'Reconnecting to the saved reply…' : 'Reprise de la réponse…';
      while (current() && !recoverySignal.aborted) {
        const data = await api(url, { signal: AbortSignal.any([recoverySignal, AbortSignal.timeout(5500)]) }).catch(() => null);
        if (!current() || recoverySignal.aborted) return null;
        const turn = data?.turn;
        if (turn?.clientTurnId === turnId && turn.sessionId === session.sessionId) {
          if (turn.outcome !== 'completed' || turn.interrupted || !turn.replyText?.trim()) return null;
          showPageBlocks(turn.display);
          if (ConversationWritten.valid(turn.written)) showWritten(turn);
          showTools(turn.toolEvidence);
          showExecution(turn);
          workflow?.stream(turnId, { type: 'done', data: turn });
          activity('done', { sessionId: session.sessionId, traceId: turn.traceId });
          return { text: turn.replyText, language: turn.speechLanguage || turnLanguage };
        }
        await new Promise(resolve => setTimeout(resolve, 1600));
      }
      return null;
    };
    let response;
    try {
      response = await fetch(`${sessionBase}/${encodeURIComponent(session.sessionId)}/turns/text`, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, turnId, attachmentIds, screen: board.context(), ...(ambient?.context() && { artx: ambient.context() }), ...(!family && { ephemeral: session.ephemeral, presentationCompanion, presentationPinned: companion?.pinned() === true }), language: preference, channel: textBusy ? 'text' : 'voice', stream: true, soundPlayback: true }) });
      if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.message || 'Conversation unavailable'); }
    } catch (error) {
      const saved = !response && await recoverReply();
      if (saved) return saved;
      activity('execution-interrupted'); workflow?.stream(turnId, { type: signal.aborted ? 'interrupted' : 'error' }); throw error;
    }
    if (!session.ephemeral) { work?.follow(session.sessionId); companion?.follow(); }
    if (response.status === 202) {
      workflow?.stream(turnId, { type: 'deferred' });
      const body = await response.json();
      const saved = body.data;
      if (saved?.reply) {
        let source = saved;
        if (!ConversationWritten.valid(source.written)) {
          const history = await api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/history`, { signal }).catch(() => null);
          source = history?.turns?.find(turn => saved.traceId && turn.traceId === saved.traceId || turn.clientTurnId === turnId);
        }
        showPageBlocks(source?.display || saved.display);
        if (ConversationWritten.valid(source?.written)) showWritten(source);
        return saved.reply;
      }
      const recovered = await recoverReply();
      if (recovered) return recovered;
      return { text: turnLanguage === 'en' ? 'Your request is saved. I’m checking its result without running it again.'
        : 'Ta demande est enregistrée. Je vérifie son résultat sans la relancer.', language: turnLanguage, awaitingOriginalReply: true };
    }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = '', answer = '', result, noticed = false, workAccepted = false;
    const said = new Set();
    const agentName = id => agents.find(agent => agent.id === id)?.name || id.charAt(0).toUpperCase() + id.slice(1);
    const announcements = activityAnnouncements.begin(line => {
      if (!signal.aborted && !interruptedTurns.has(turnId) && !said.has(line.text)) {
        said.add(line.text); el('conversationStatus').textContent = line.text;
        if (line.spoken) {
          transcript.querySelector('.empty')?.remove();
          const row = document.createElement('div'); row.className = 'conversation-message activity'; row.textContent = line.text;
          transcript.insertBefore(row, partial); transcript.scrollTop = transcript.scrollHeight;
          onNotice?.(line.text);
        }
      }
    }, { signal, agentName, onInterim: onSayEnd && (() => { if (current()) onSayEnd(); }) });
    const consume = line => {
      if (signal.aborted) throw new DOMException('Conversation cancelled', 'AbortError');
      if (!line.trim()) return;
      const event = JSON.parse(line);
      workflow?.stream(turnId, event);
      if (event.type === 'timer') kitchenTimer?.apply(event.timer);
      if (event.type === 'accepted') { workAccepted = true; void work?.poll(); }
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'written' && !interruptedTurns.has(turnId) && writing.push(event)) showWritten(writing.snapshot());
      if (event.type === 'execution' && !interruptedTurns.has(turnId)) activity('execution', { data: { execution: event.evidence }, completed: false });
      if (event.type === 'speaker' && current()) {
        turnSpeaker = event.speaker || null;
        if (turnSpeaker) el('conversationStatus').textContent = ConversationSettings.voiceStatus('thinking', turnLanguage === 'fr', voiceName(turnSpeaker));
      }
      if (event.type === 'tools') { showTools(event.evidence); activity('tools', { count: event.evidence?.receipts?.length || 1 }); }
      if (event.type === 'scene' && !interruptedTurns.has(turnId)) activity('scene', { scene: event.scene });
      // An illustration goes to its corner frame (#1304), never to the board.
      if (event.type === 'show' && (family ? current() : !interruptedTurns.has(turnId))) {
        if (event.block?.presentation === 'illustration') { if (framed) window.IllustratedFrame?.show(event.block); }
        else {
          if (event.block?.kind === 'page') presentedPages.add(event.block.body);
          if (!showExplicitImage(event.block)) show(mathCard(event.block, session, turnId));
        }
      }
      if (event.type === 'status' && event.phase === 'consulting') el('conversationStatus').textContent = turnLanguage === 'en' ? `${voiceName()} is checking. You can keep talking.` : `${voiceName()} vérifie. Vous pouvez continuer à parler.`;
      if (event.type === 'status' && event.phase === 'activity') voiceHealth.activity();
      announcements.update(event);
      if (!interruptedTurns.has(turnId) && event.type === 'status' && ['loading', 'pending', 'waiting_host'].includes(event.phase)) {
        el('conversationStatus').textContent = event.phase === 'waiting_host'
          ? `${voiceName(turnSpeaker)} is waiting for available resources. Your message is kept; the wait duration is unknown.`
          : event.phase === 'loading'
          ? 'Loading your Open model… your message is waiting here.'
          : 'Waiting for the current model work on inference-host…';
        // In a voice turn Nestor says it once, before the answer (#62).
        if (event.phase === 'waiting_host' && !noticed) { noticed = true; activity('host-busy'); onNotice?.(turnLanguage === 'en'
          ? 'One moment, the inference engine is busy. Your message is kept.' : 'Un instant, le moteur est occupé. Ta demande est conservée.'); }
      }
      // One short fixed reaction Core chose for this voice turn. It gets its own automatic line, and only once it is actually said.
      if (event.type === 'reaction' && typeof event.text === 'string' && !interruptedTurns.has(turnId)) onReaction?.(event.text, () => {
        if (signal.aborted || interruptedTurns.has(turnId)) return;
        transcript.querySelector('.empty')?.remove();
        const row = document.createElement('div'); row.className = 'conversation-message activity'; row.textContent = event.text;
        transcript.insertBefore(row, partial); transcript.scrollTop = transcript.scrollHeight;
      });
      if (event.type === 'delta' && !interruptedTurns.has(turnId)) {
        answer += event.delta;
        if (!partial) { partial = document.createElement('div'); partial.className = 'conversation-message assistant'; if (turnSpeaker) partial.dataset.speaker = turnSpeaker.name; transcript.append(partial); }
        partial.dataset.turn = turnId;
        if (!partial._writtenTurn) partial.textContent = answer; onDelta(event.delta, event.language); activity('delta', { size: event.delta.length });
      }
      // A screen block can take time to stream. Speak the preceding summary now.
      if (['say_boundary', 'say_end'].includes(event.type) && !interruptedTurns.has(turnId)) onSayEnd?.();
      if (event.type === 'done') { result = event.data; if (!textBusy) profileTest?.turn(space, turnId, result); showPageBlocks(result.display); if (result.familyDrawing && current()) (result.display || []).forEach(showExplicitImage); if (ConversationWritten.valid(result.written)) showWritten({ written: result.written, display: result.display }); activity('done', { sessionId: session.sessionId, traceId: event.data?.traceId }); if (!workAccepted && !session.ephemeral && !result.familyDrawing) void brain.follow(session.sessionId, event.data?.traceId).then(review => workflow?.review(turnId, review, session.sessionId)); if (!session.ephemeral) void work?.poll(); }
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let end;
        while ((end = pending.indexOf('\n')) >= 0) { consume(pending.slice(0, end)); pending = pending.slice(end + 1); }
        if (done || result?.reply) break;
      }
      if (!result?.reply && pending.trim()) consume(pending);
      if (!result?.reply) throw new Error('The reply was interrupted. Start again when ready.');
      if (!session.ephemeral) void recap?.refresh(session.sessionId);
      personalNotes.show(result.continuity?.personal); degradedReply = result.routing?.fallbackUsed === true;
      showTools(result.tools);
      showExecution(result);
      // The agent consulted a team member (#41): its answer is collected and said like a member's late reply.
      if (result.consult) void followMember(session, result.consult.turnId, result.consult.speaker);
      return { ...result.reply, sound: result.sound, ...(family && current() && result.handoff === 'forge-3d' && { handoff: result.handoff }) };
    } catch (error) {
      await reader.cancel().catch(() => {});
      const saved = await recoverReply();
      if (saved) return saved;
      activity('execution-interrupted'); workflow?.stream(turnId, { type: signal.aborted ? 'interrupted' : 'error' }); throw error;
    }
    finally { announcements.end(); await reader.cancel().catch(() => {}); }
  }
  const currentMember = () => ConversationTeam.currentSelection({ session: conversation.session, engine: backendPicker.value,
    nativeAgentId: selectedAgent().id, personaId: selected().id, state: conversation.state });
  const speakingMember = () => conversation.activeTurn?.speaker || (conversation.activeTurn?.id === activeBrowserTurn ? turnSpeaker : null);
  const voiceName = speaker => ConversationTeam.memberName(team, agents, family ? 'family' : speaker?.agentId || currentMember().agentId);
  const stateLabel = state => ConversationSettings.voiceStatus(state, language.value === 'fr', voiceName(speakingMember()));
  const renderMicrophone = (state = conversation.state) => ConversationSettings.renderMicrophone(el('conversationStart'), {
    state, fr: language.value === 'fr', name: voiceName(['thinking', 'preparing', 'speaking'].includes(state) ? speakingMember() : null),
    family, hasSession: Boolean(conversation.session), textBusy, enteringSpace
  });
  const listeningStatus = () => language.value === 'fr'
    ? conversation.wake.active() ? 'Écoute ouverte · Pause coupe le micro.' : 'En veille · dites « Hey Nestor ».'
    : conversation.wake.active() ? 'Listening · conversation continues until Pause.' : 'Standby · say “Hey/Eille/Oh/Ah/Yo Nestor”.';
  // The voice ladder and the VoiX backup (X-Voix-Upstream) share one notice.
  let ladderNotice = '', voixUpstream = '';
  // What the page measured on the last turn: slow recognition, a slow answer, choppy speech.
  const voiceHealth = new AgentXVoiceHealth.VoiceHealth();
  const renderVoiceNotice = () => { const text = [NestorVoixUpstream.composeNotice(ladderNotice, voixUpstream), voiceHealth.notice()].filter(Boolean).join(' '), node = el('conversationVoiceNotice'); node.hidden = !text; node.textContent = text; };
  const voiceNotice = text => { ladderNotice = text || ''; renderVoiceNotice(); };
  const noteUpstream = state => { const active = typeof state === 'string' ? state : state?.active; if (active) { voixUpstream = active; renderVoiceNotice(); } };
  void api('/api/voix/upstream').then(state => { if (!voixUpstream) noteUpstream(state); }, () => {});
  const transport = AgentXVoiceTransport.create({ onUpstream: noteUpstream });
  // Fallback ladder: chosen voice, persona voice, catalog voice, then the browser's own voice.
  const voiceLadder = AgentXSpeechLadder.createSpeechLadder({
    request: transport.requestSpeech, deviceVoice: () => Boolean(window.speechSynthesis),
    unavailable: 'Voice is unavailable right now. Your conversation continues in text.' });
  // `after` is speech that failed while it played: the clause restarts on the voice below it.
  async function synthesize(text, lang, persona, voicePrefs, signal, source = 'Conversation', after = null) {
    const choices = P.speechChoices(persona, lang, voicePrefs);
    const response = await voiceLadder.speak({ text, language: lang, choices, after }, signal);
    const rung = voiceLadder.rungOf(response);
    voiceNotice(response.browserSpeech ? 'Server voice unavailable: using this browser’s voice.' : rung ? 'Chosen voice unavailable: using a backup voice.' : '');
    if (response.browserSpeech) return response;
    // The speech receipt moved to the voice workshop; a page without it still speaks.
    const receipt = el('conversationSpeechReceipt');
    if (receipt && !signal.aborted) {
      const acknowledged = decodeURIComponent(response.headers.get('X-Voix-Voice') || '');
      const actualLanguage = response.headers.get('X-Nestor-Speech-Language');
      receipt.hidden = false;
      receipt.textContent = source + ' synthesis · ' + persona.name + ' · '
        + (actualLanguage || lang) + ' · ' + (acknowledged || choices[rung].voice)
        + (acknowledged ? ' (voice acknowledged by the speech proxy)' : ' (requested voice; no proxy receipt)');
    }
    return response;
  }
  // Keep the screen on while a conversation is active. A phone that sleeps
  // hides the page, which pauses the conversation and drops the pending reply.
  let screenLock = null, screenWanted = false, screenRequest = null;
  function holdScreen(wanted) {
    screenWanted = wanted;
    if (wanted && !screenLock && !screenRequest && !document.hidden && navigator.wakeLock) {
      screenRequest = navigator.wakeLock.request('screen').then(lock => {
        screenLock = lock;
        lock.addEventListener('release', () => { if (screenLock === lock) screenLock = null; });
        if (!screenWanted) holdScreen(false);
      }).catch(() => {}).finally(() => { screenRequest = null; });
    } else if (!wanted && screenLock) {
      const lock = screenLock; screenLock = null; lock.release().catch(() => {});
    }
  }
  // The docked avatar (avatar-dock.js) follows these and the persona-presence samplers.
  function activity(kind, detail = {}) { window.dispatchEvent(new CustomEvent('persona-activity', { detail: { space, kind, ...detail } })); }
  let lastGreeting = '', lastWakeReply = '';
  function openFamilyForge(reply) {
    if (!family || reply?.handoff !== 'forge-3d' || !voiceHost.isConnected || document.hidden) return false;
    const href = window.HouseholdNavigation?.familyForgeHref;
    if (!href) return false;
    conversation.stop(true);
    window.location.assign(href);
    return true;
  }
  const avatar = window.AvatarDock?.mount({ space: family ? 'family' : 'personal', status: el('conversationStatus'),
    // The same button pauses an active conversation: a tap only ever starts or resumes one.
    onTap: () => { const start = el('conversationStart'); if (start.hidden || start.disabled || !['idle', 'paused', 'error'].includes(conversation.state)) return false; start.click(); return true; },
    // A line typed under the full-screen face goes through the page's own composer.
    onSend: text => { el('conversationMessage').value = text; composer.sync(); el('conversationText').requestSubmit(); return true; } });
  // Both spaces: the sky, notes and silent moments behind the full-screen face (nestor-ambient.js).
  // Both spaces send their own display observation with the conversation turn.
  const ambient = window.NestorAmbient?.mount({ space });
  // Super Dad: small live frames beside the full-screen face (nestor-frames.js).
  const frames = family ? null : window.NestorFrames?.mount({ space });
  // Browser speech recognition only with the instance gate and this browser's consent (per space).
  let renderSpeechFallback = () => {};
  const speechFallback = NestorSpeechFallback.createSpeechFallback({ space, storage, allowed: runtime?.browserSpeechFallback?.[family ? 'family' : 'personal'] === true,
    Recognition: window.SpeechRecognition || window.webkitSpeechRecognition, onChange: state => renderSpeechFallback(state),
    listening: () => ['listening', 'hearing', 'transcribing', 'waiting', 'thinking', 'preparing', 'speaking'].includes(conversation.state),
    language: () => conversation.selection?.language || language.value,
    transcribeLocal: transport.transcribe });
  const followMember = window.followConversationMember({ api, sessionBase, transcript, status: el('conversationStatus'), language, getConversation: () => conversation, show });
  const voiceHost = el('conversationPresence');
  const conversation = new NestorConversation.Conversation({
    recoverCapture: true, repairConversation: family, naturalFamilySpeech: family, microphoneIntent: rememberVoiceIntent,
    canReopenDevice: family && ConversationSettings.canReopenFamilyDevice, selectedInputDevice: () => window.AgentXVoiceSettings?.inputDevice('family'),
    canResumeRecognition: () => !voiceHost.isConnected || !microphoneWanted ? null : !document.hidden && navigator.onLine !== false,
    requestPolicy: requestPrivacy, prepareTurnSession: preparePrivacy,
    readyToSpeak: () => avatar?.ready,
    openAudio: (signal, onError, options) => NestorConversation.openAudio(signal, onError, { ...options, captureScope: family ? 'family' : 'personal', observeSpeech: true,
      onPlaybackMetrics: metrics => { lastPlaybackMetrics = metrics; voiceHealth.segment(metrics); renderVoiceNotice(); } }).then(audio => speechFallback.wrapAudio(audio)), createSession, message, turn: streamedTurn,
    async interrupt(session, turnId, signal, { stop = false } = {}) {
      let result;
      do {
        result = await api(sessionBase + '/' + encodeURIComponent(session.sessionId) + '/interrupt',
          { method: 'POST', signal, body: JSON.stringify({ turnId, ...(stop ? { stop: true } : {}) }) });
      } while (result.pending && !signal.aborted);
      // A team member keeps working when the person speaks again; its reply is said at the next pause.
      if (result.detached) void followMember(session, turnId, turnSpeaker);
      return result;
    },
    interrupted() {
      interruptedTurns.add(activeBrowserTurn);
      workflow?.stream(activeBrowserTurn, { type: 'interrupted' });
      const row = partial || transcript.querySelector('.conversation-message.assistant:last-of-type');
      if (row) { row.dataset.interrupted = 'true'; row.setAttribute('aria-label', 'Interrupted reply'); }
      partial = null;
    },
    transcribe: (blob, lang, signal) => speechFallback.transcribe(blob, lang, signal),
    enteredStandby() {
      transcript.querySelector('.empty')?.remove();
      if (transcript.lastElementChild?.dataset.localControl === 'standby') return;
      const row = document.createElement('p');
      row.className = 'muted';
      row.dataset.localControl = 'standby';
      const lang = NestorSpeech.explicitSpeechLanguage(language.value) || conversation.session?.defaultLanguage;
      row.textContent = lang === 'en' ? `${voiceName()} is on standby. Say “Hey Nestor” to resume.`
        : `${voiceName()} est en veille. Dis « Hey Nestor » pour reprendre.`;
      transcript.append(row);
      transcript.scrollTop = transcript.scrollHeight;
    },
    afterReply: openFamilyForge,
    localControl: (text, options) => quickAgents?.localControl(text) || (framed && window.IllustratedFrame?.localControl(text, options))
      || idlePhotos?.localControl(text, options) || screenCommand?.(text, options) || null,
    transcriptionStarted: turnId => workflow?.capture(conversation.session?.sessionId, turnId),
    transcriptionDone: (turnId, values) => { latestVoiceTimings = values || {}; workflow?.timings(turnId, values); },
    transcriptionEnded: (turnId, receipt) => workflow?.captureEnd(turnId, receipt),
    // Recognition started during a pause uses the local transcriber only: the browser's own
    // recognizer hands its text over once, and an early failure must not switch engines.
    transcribeEarly: (blob, lang, signal) => (speechFallback.state().active ? null : transport.transcribe(blob, lang, signal)),
    // The person starts speaking: wake speech recognition while they talk (best effort).
    warm: transport.warm,
    // The voice loop's timeline of a spoken turn, kept by Core on that recorded turn.
    timings: (session, turnId, timings) => { latestVoiceTimings = timings; profileTest?.timings(space, turnId, timings); voiceHealth.turn(turnId, timings); workflow?.timings(turnId, timings); renderVoiceNotice(); return api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/voice-timings`,
      { method: 'POST', keepalive: true, body: JSON.stringify({ turnId, timings }) }).then(receipt => {
        if (!receipt?.pending) void replyReplay?.refresh(session, turnId, timings);
        return receipt;
      }); },
    async synthesize(reply, signal) {
      const lang = NestorSpeech.normalizeSpeechLanguage(reply.language) || 'fr';
      // A member who answers directly speaks with its own personality's voice, not the session's choices.
      const speaker = reply.speaker?.personaId ? reply.speaker : speakingMember();
      const member = speaker && personas.find(p => p.id === speaker.personaId);
      const persona = member || conversation.session?.persona || selected();
      return synthesize(reply.text, lang, persona, member ? {} : conversation.session?.voice || {}, signal, 'Conversation', reply.after);
    },
    // The household speaks French unless English was chosen; the browser's own
    // locale greeted a French family in English. The line
    // shows in the transcript too, and the face opens its eyes as it is spoken.
    async greet(session, signal) {
      const lang = NestorSpeech.explicitSpeechLanguage(language.value) || conversation.session?.defaultLanguage || NestorSpeech.DEFAULT_LANGUAGE;
      const text = lastGreeting = NestorGreetings.greetingFor({ space, language: lang, wakeWord: !!conversation.selection?.wakeWord, previous: lastGreeting });
      // While the greeting is spoken, Core warms this conversation's own prompt (voice-warmup.js),
      // so the first question is not preceded by a full prompt read. Best effort.
      if (!family && session?.sessionId) void api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/warm`,
        { method: 'POST', body: JSON.stringify({ greeting: text }) }).catch(() => {});
      const speech = await synthesize(text, lang, session?.persona || selected(), session?.voice || {}, signal, 'Greeting');
      if (!signal.aborted) message('assistant', (lang === 'en' ? 'Automatic greeting — ' : 'Accueil automatique — ') + text);
      return speech;
    },
    wakeReply() {
      const lang = NestorSpeech.explicitSpeechLanguage(language.value) || conversation.session?.defaultLanguage || NestorSpeech.DEFAULT_LANGUAGE;
      return { text: lastWakeReply = NestorGreetings.wakeReply({ language: lang, previous: lastWakeReply }), language: lang };
    }
  }, (state, detail) => {
    if (conversation.session?.sessionId && !conversation.session.ephemeral) { workflow?.follow(conversation.session.sessionId); work?.follow(conversation.session.sessionId); }
    if (state === 'listening') void work?.naturalPause();
    if (state === 'paused') work?.refresh();
    if (state === 'idle' && !open.checked) void releaseOpen();
    if (state === 'starting') void speechFallback.probe(() => api('/api/voix/health'));
    speechFallback.sync();
    el('conversationStatus').textContent = detail || (state === 'listening' && conversation.selection?.wakeWord ? listeningStatus() : stateLabel(state));
    const conversationBusy = textBusy || ['hearing', 'transcribing', 'thinking', 'waiting', 'preparing', 'speaking', 'reviewing', 'recovering'].includes(state);
    el('conversationPresence').dataset.state = state;
    el('conversationPresence').dataset.conversationBusy = String(conversationBusy);
    const reviewing = state === 'reviewing';
    const active = renderMicrophone(state);
    holdScreen(active || textBusy);
    const lockReason = renderTeam(active || textBusy);
    el('conversationWho').dataset.locked = String(!!lockReason);
    // Language and interruption are read at each turn, so they stay changeable while the conversation runs.
    for (const node of [language, interruption]) { node.disabled = false; node.title = ''; }
    [backendPicker, agentPicker, picker, open].forEach(node => {
      node.disabled = active || !!conversation.session || textBusy || (node === agentPicker && (family || !agentCatalog || backendPicker.value !== 'openclaw'));
      node.title = node.disabled && lockReason ? lockReason : '';
    });
    renderModel();
    renderPrivacy();
    wake.disabled = textBusy || !['idle', 'paused', 'error', 'listening'].includes(state);
    // Waiting voice (open listening or wake standby) accepts a typed message as its next turn.
    const typing = active && !conversation.canType();
    el('conversationText').querySelector('button').disabled = typing || reviewing || textBusy;
    if (!family) { el('conversationFiles').disabled = typing || reviewing || textBusy; renderDraftFiles(); }
    renderAudioReview();
    window.dispatchEvent(new CustomEvent('persona-presence', { detail: { personaId: conversation.session?.persona?.id || selected().id,
      personaVersion: conversation.session?.persona?.version || selected().version, state,
      conversationBusy, visual: conversation.session?.visual || conversation.session?.persona?.visual || selected().visual || null,
      sample: { speech: () => conversation.audio?.readSpeechSample?.(), input: () => conversation.audio?.readInputLevel?.(),
        // Waiting for "Hey Nestor": the face dozes until the word wakes him.
        asleep: () => !!conversation.selection?.wakeWord && ['listening', 'hearing'].includes(conversation.state) && !conversation.wake.active() } } }));
  });
  const onRecognitionOnline = () => { if (voiceHost.isConnected) conversation.retryRecognition(); };
  const onVoiceIntent = event => { if (voiceHost.isConnected && event.key === voiceIntentKey && event.newValue === 'off') { microphoneWanted = false; conversation.stop(true); } };
  const voiceEvents = new AbortController();
  window.addEventListener('online', onRecognitionOnline, { signal: voiceEvents.signal }); window.addEventListener('storage', onVoiceIntent, { signal: voiceEvents.signal });
  const voiceLifetime = new MutationObserver(() => {
    if (voiceHost.isConnected) return;
    conversation.changed = () => {}; conversation.stop(true); disposeVoiceListeners();
  });
  const disposeVoiceListeners = () => { voiceLifetime.disconnect(); voiceEvents.abort(); };
  voiceLifetime.observe(document.body, { childList: true, subtree: true });
  renderSpeechFallback = NestorSpeechFallback.mountSpeechFallbackPanel(speechFallback, { notice: el('conversationBrowserSttNotice'),
    settings: fallbackSettings, indicator: el('conversationBrowserSttIndicator') },
  { onConsent: () => { if (conversation.state === 'reviewing') void conversation.start(selection()); } });
  let workshop = null;
  function renderAudioReview() {
    if (conversation.state === 'listening' && conversation.selection?.wakeWord && !conversation.repairs?.pending && !conversation.repairs?.carry) el('conversationStatus').textContent = listeningStatus();
    workshop?.refresh();
  }
  function syncVoicePreferences() {
    preferences = P.read(storage, catalog); interruption.checked = preferences.interruption;
    language.value = P.profile(preferences.profiles[picker.value]).language;
    try { const saved = storage?.getItem(listeningKey); wake.checked = (['wake','open'].includes(saved) ? saved : defaultListening) === 'wake'; } catch {}
    conversation.setLanguage(language.value); conversation.setInterruption(interruption.checked);
    if (conversation.selection?.wakeWord !== wake.checked) conversation.setWakeWord(wake.checked);
    if (conversation.selection) conversation.selection.voice = selection().voice;
    describeListening(); describe();
  }
  window.addEventListener('storage', event => { if (event.key === 'household.conversation.preferences.v2' || event.key === listeningKey) syncVoicePreferences(); });
  window.addEventListener('pageshow', event => { if (event.persisted) syncVoicePreferences(); });
  el('conversationWorkshop').onclick = async () => {
    workshop = await window.AgentXVoiceWorkshop.open({ scope: family ? 'family' : 'personal', conversation, selection,
      personas: catalog, measurements: () => ({ ...latestVoiceTimings, ...lastPlaybackMetrics }), extraSettings: fallbackSettings, flow: family ? null : diagnosticFlow,
      onSaved: () => { conversation.stop(true); syncVoicePreferences(); } });
  };
  function showExecution(data) {
    activity('execution', { data });
    const text = engines.observed(data);
    el('conversationExecution').textContent = text;
    el('conversationExecution').hidden = family || !text;
  }
  function showTools(evidence) {
    const receipts = evidence?.receipts || [];
    const box = el('conversationTools'); box.hidden = !receipts.length && !['unavailable', 'not_supported', 'not_run'].includes(evidence?.status);
    if (box.hidden) return;
    el('conversationToolsStatus').textContent = engines.toolStatus(evidence);
    el('conversationToolsReceipt').textContent = JSON.stringify(evidence, null, 2);
  }
  function renderTeam(busy = false) {
    if (family) return '';
    const backend = conversation.session?.backend || backendPicker.value;
    companion?.configure(backend);
    const sourceNotice = el('conversationNativeSourceNotice');
    sourceNotice.textContent = engines.sourceNotice(runtime, backend);
    sourceNotice.hidden = !sourceNotice.textContent;
    quickAgents?.update();
    return ConversationTeam.renderSelection({ el, list: team, agents, activeAgentId: conversation.session?.agentId || agentPicker.value,
      backend, busy, session: conversation.session, localOnly: runtime?.protectedSourcesLocalOnly, esc });
  }
  function selectMember({ agentId, personaId }, backend = 'openclaw') {
    preferredEngine = backendPicker.value = backend;
    try { storage?.setItem(backendKey, backend); } catch {}
    agentPicker.value = agentId;
    syncStyles();
    if ([...picker.options].some(option => option.value === personaId)) picker.value = personaId;
    picker.onchange();
  }
  if (!family) el('conversationTeam').onclick = event => {
    const card = event.target.closest('button[data-agent]');
    if (card && !card.disabled && !conversation.session && !runtime?.protectedSourcesLocalOnly) selectMember({ agentId: card.dataset.agent, personaId: card.dataset.persona });
  };
  function syncStyles() {
    if (family || conversation.session) return;
    const offered = backendPicker.value === 'hermes' ? ConversationTeam.stylesFor(personas, 'main') : ConversationTeam.stylesFor(personas, agentPicker.value);
    if (!offered.length) return;
    const current = offered.some(p => p.id === picker.value) ? picker.value : (offered.find(p => p.agentId === agentPicker.value) || offered[0]).id;
    picker.replaceChildren(...offered.map(p => new Option(p.name, p.id)));
    picker.value = current;
    el('conversationPersonaField').hidden = offered.length < 2;
  }
  // Why the model switch is fixed, or what it will do.
  function renderModel() {
    const backend = conversation.session?.backend || backendPicker.value, hint = el('conversationModelHint');
    if (backend === 'hermes') { open.disabled = true; hint.textContent = 'Hermes uses its own model; Abliterated does not apply.'; }
    else if (conversation.session) hint.textContent = (open.checked ? 'Abliterated' : 'Standard') + ' for this conversation. Start a new one to switch.';
    else if (textBusy) hint.textContent = 'Locked while Nestor is working.';
    else hint.textContent = open.checked ? 'Local uncensored model, loaded on demand.' : 'Everyday model.';
    open.title = open.disabled ? hint.textContent : '';
    summarize();
  }
  function describe() {
    if (framed) window.IllustratedFrame?.follow(conversation.session);
    syncStyles(); renderMicrophone(); renderTeam();
    const agent = agents.find(agent => agent.id === (conversation.session?.agentId || agentPicker.value)) || selectedAgent();
    const backend = conversation.session?.backend || backendPicker.value;
    const native = backend === 'openclaw', hermes = backend === 'hermes';
    if (hermes) { open.checked = false; el('conversationOpenStatus').hidden = true; }
    agentPicker.disabled = family || !native || !agentCatalog || !!conversation.session;
    // With two or more members, the "Talk with" bar is the member picker.
    el('conversationNativeAgent').hidden = !native || !el('conversationTeam')?.hidden;
    el('conversationAgentDescription').textContent = hermes ? 'Hermes uses its own account and model; voice and history stay in AgentX.'
      : !native ? 'AgentX routing picks the model.' : agentCatalog ? `${agent.name} · OpenClaw model ${agent.model || 'native default'}.`
      : 'Member list unavailable; Main still answers.';
    renderModel();
    el('conversationAgentContext').textContent = family ? 'Nestor · family conversations and memories.' : hermes ? 'Nestor · Hermes conversation with the context provided by AgentX.' : native ? agent.name + ' · conversations, tools and private memories.' : 'Conversation with the context provided to AgentX.';
    if (family) { open.checked = false; personalNotes.show(null); }
    const p = conversation.session?.persona || selected(), visual = P.visual(conversation.session?.visual || p.visual);
    avatar?.setVisual(visual);
    el('conversationInitial').textContent = visual?.style === 'cloud' ? '☁' : p.name.charAt(0);
    el('conversationInitial').hidden = visual?.style === 'orb';
    el('conversationPresence').dataset.style = visual?.style || 'initials';
    el('conversationPresence').style.setProperty('--presence-color', visual?.color || '#52cfc5');
    el('personaDescription').textContent = p.description || p.name;
  }
  const restoreProfile = () => {
    const profile = P.profile(preferences.profiles[picker.value]);
    language.value = profile.language;
  };
  backendPicker.onchange = () => {
    preferredEngine = backendPicker.value;
    privacyBackend = null;
    if (!engines.available(runtime, family).includes(backendPicker.value)) backendPicker.value = engines.choose(runtime, family);
    if (!family) { try { storage?.setItem(backendKey, backendPicker.value); } catch {} }
    if (backendPicker.value === 'hermes') { open.checked = false; if (personas.some(p => p.id === 'nestor')) picker.value = 'nestor'; void releaseOpen(); }
    restoreProfile(); describe();
  };
  agentPicker.onchange = () => { savePreferences(); describe(); };
  picker.onchange = () => { restoreProfile(); savePreferences(); describe(); };
  for (const field of [language]) field.onchange = () => { savePreferences(); describe(); work?.refresh(); };
  language.addEventListener('change', () => { conversation.setLanguage(language.value); summarize(); });
  window.AgentXVoiceSettings.bindInterruption(interruption, enabled => conversation.setInterruption(enabled),
    error => { el('conversationPreferencesStatus').textContent = error.message; }, { signal: voiceEvents.signal });
  restoreProfile(); describe();
  open.onchange = () => { privacyChoice.select(open.checked); if (open.checked) void openHold.start(); else void releaseOpen(); renderModel(); renderPrivacy(); };
  if (!family) {
    el('conversationEphemeral').onchange = event => { privacyChoice.choose(event.target.checked); renderPrivacy(); };
    el('conversationPrivacyDirect').onclick = () => {
      privacyBackend = 'agentx';
      if (!conversation.session) { backendPicker.value = 'agentx'; describe(); }
      renderPrivacy();
    };
  }
  const selectVoiceEngine = () => {
    if (!family && runtime?.localSpokenDialogue && !conversation.session && !engines.available(runtime, false).includes(preferredEngine) && !open.checked && selectedAgent()?.id === 'main') {
      backendPicker.value = 'agentx';
      restoreProfile(); describe();
    }
  };
  const startVoice = options => {
    if (options?.automatic && !microphoneWanted) return;
    selectVoiceEngine();
    stopPreview();
    preferences.lastVoice = chosenVoice(); savePreferences();
    if (open.checked) void openHold.start();
    return conversation.start(selection(), options);
  };
  el('conversationStart').onclick = () => {
    if (!['idle', 'paused', 'error', 'reviewing'].includes(conversation.state)) { conversation.pause(); return; }
    return startVoice();
  };
  el('conversationNew').onclick = () => {
    stopPreview();
    if (framed) window.IllustratedFrame?.end();
    captureRequests?.reset(); privacyChoice.reset(open.checked); privacyBackend = null;
    recap?.clear();
    el('conversationResume').hidden = true; setHistoryOpen(false); conversation.stop(); work?.reset(); workflow?.reset(); void releaseOpen(); partial = null;
    transcript.innerHTML = '<p class="empty">Our conversation will appear here.</p>'; clearBoard(); brain.reset(); showExecution(null);
    personalNotes.show(null);
    if (!family) backendPicker.value = engines.choose(runtime, false, preferredEngine);
    showTools(null); if (!privacyChoice.snapshot().ephemeral) void recap?.refresh();
    el('conversationMessage').value = ''; composer.sync(); drafts.clear(); restoreProfile(); describe(); el('conversationMessage').focus();
  };
  el('conversationMessage').addEventListener('input', () => {
    if (el('conversationMessage').value.trim()) window.dispatchEvent(new CustomEvent('nestor-question-start'));
  });
  // Enter sends, Shift+Enter adds a line; an IME composition keeps its Enter.
  el('conversationMessage').addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    el('conversationText').requestSubmit();
  });
  el('conversationText').onsubmit = async event => {
    event.preventDefault();
    const typed = el('conversationMessage');
    if (!drafts.hasFiles() && ((framed && window.IllustratedFrame?.localControl(typed.value, { followup: true })) || screenCommand?.(typed.value))) { typed.value = ''; composer.sync(); return; }
    if (!textBusy && conversation.canType()) return typedDuringVoice();
    if (textBusy || !['idle', 'paused', 'error'].includes(conversation.state)) return;
    const input = el('conversationMessage'), text = input.value.trim(); if (!text) return;
    stopPreview();
    const submittedPrivacy = requestPrivacy();
    let shown = false;
    textBusy = true; conversation.abort = new AbortController(); const epoch = ++conversation.epoch;
    conversation.show('thinking');
    try {
      if (open.checked) await openHold.start();
      if (!conversation.current(epoch)) return;
      let session = conversation.session || await createSession({ ...selection(), ...submittedPrivacy }, conversation.abort.signal);
      session = await preparePrivacy(session, submittedPrivacy, conversation.abort.signal);
      if (!conversation.current(epoch)) return;
      conversation.session = session;
      const attachments = await uploadDraftFiles(session, conversation.abort.signal);
      if (!conversation.current(epoch)) return;
      message('user', text, false, null, attachments);
      // The message now lives in the transcript: empty the composer at once,
      // unless the person already started typing the next one.
      shown = true; if (input.value.trim() === text) input.value = '';
      drafts.clear();
      const reply = await streamedTurn(conversation.session, text, conversation.abort.signal, undefined, { attachmentIds: attachments.map(item => item.id), requestPolicy: submittedPrivacy });
      if (conversation.current(epoch)) { message('assistant', reply.text, false, reply.sound); if (!openFamilyForge(reply)) conversation.show('paused'); }
    } catch (error) {
      // A failed send gives the text back so it can be sent again.
      if (shown && !input.value.trim()) input.value = text;
      if (conversation.current(epoch)) conversation.fail(error, epoch);
    }
    finally {
      composer.sync(); textBusy = false; conversation.show(conversation.state, el('conversationStatus').textContent);
      if (document.hidden) void releaseOpen(); // finished while the page was hidden
    }
  };
  async function typedDuringVoice() {
    const input = el('conversationMessage'), text = input.value.trim(); if (!text) return;
    textBusy = true; conversation.show(conversation.state);
    const submittedPrivacy = requestPrivacy();
    let attachments = null, failure = '';
    try { conversation.session = await preparePrivacy(conversation.session, submittedPrivacy, conversation.abort.signal); attachments = await uploadDraftFiles(conversation.session, conversation.abort.signal); }
    catch (error) { failure = error.message; }
    textBusy = false;
    if (!attachments) { conversation.show(conversation.state, failure); return; }
    if (input.value.trim() === text) input.value = '';
    drafts.clear();
    if (!await conversation.typed(text, { attachments, requestPolicy: submittedPrivacy }) && !input.value.trim()) input.value = text;
    composer.sync();
  }
  const captureRequests = family ? null : window.NestorScreenCapture.mount({ host: el('conversationText'), api, base: sessionBase,
    getSession: () => conversation.session, busy: () => textBusy || !(conversation.canType() || ['idle', 'paused', 'error'].includes(conversation.state)),
    addCapture: (snapshot, request, sessionId) => drafts.addCapture(snapshot, request, sessionId),
    hasCapture: drafts.hasCapture, removeCapture: drafts.removeCapture });
  const visit = family ? null : window.NestorGuidedVisit.mount({ host: app.querySelector('.conversation-toolbar'),
    onExpire: () => { if (document.hidden && !textBusy) { conversation.stop(true); void releaseOpen(); } } });
  ConversationSettings.watchVisibility({ conversation, eligible: family && autoStart, wanted: () => microphoneWanted,
    currentHost: () => voiceHost.isConnected, start: startVoice, signal: voiceEvents.signal, hide: () => {
      stopPreview();
      if (visit?.active() || textBusy && !(family && (conversation.audio || conversation.recovery?.device))) return;
      if (!family || !['idle', 'error'].includes(conversation.state) || conversation.audio) conversation.stop(true);
      void releaseOpen();
    } });
  window.addEventListener('pagehide', event => { if (!event.persisted) disposeVoiceListeners(); captureRequests?.dispose(); drafts.clear(); progress?.dispose(); visit?.dispose(); pagePicker?.dispose(); work?.dispose(); stopPreview(); conversation.stop(); void openHold.release({ watch: false }); });
  el('runtimePill').textContent = 'ready';
  conversation.show('idle');
  const performance = family ? null : ConversationPreferences.mount({ button: el('conversationPerformance'), api, endpoint: '/api/voice-personas/preferences',
    note: 'These settings control the additions Core provides. With OpenClaw, the agent’s own memory, history and tools are set in its native interface.',
    integrations: [{ title: 'Models, routing and local hosts', href: '/nerve-center' }, { title: 'Native agent memory and tools · OpenClaw', href: '/api/openclaw/control-launch/chat' }],
    onSaved: () => brain.reset()
  });
  window.addEventListener('pagehide', () => performance?.clear());
  const recap = family ? null : ConversationRecap.mount({ host: el('conversationRecap'), api, base: sessionBase,
    currentId: () => conversation.session?.sessionId || null, title: 'Conversation recap',
    prepare: async () => { if (textBusy || conversation.state === 'thinking') return false; conversation.stop(true); await releaseOpen(); },
    onResume: async id => { const data = await api(`${sessionBase}/${encodeURIComponent(id)}/history`); return resumeSession(data.session, el('conversationHistoryToggle')); }
  });
  if (!privacyChoice.snapshot().ephemeral) void recap?.refresh();
  let historyRequest = 0;
  function setHistoryOpen(visible, restoreFocus = false) {
    el('conversationHistory').hidden = !visible;
    el('conversationHistoryToggle').setAttribute('aria-expanded', String(visible));
    ++historyRequest;
    if (visible) void loadRecent(historyRequest);
    else if (restoreFocus) el('conversationHistoryToggle').focus();
  }
  el('conversationHistoryToggle').onclick = () => setHistoryOpen(el('conversationHistory').hidden);
  el('conversationHistoryClose').onclick = () => setHistoryOpen(false, true);
  el('conversationHistory').onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); setHistoryOpen(false, true); }
  };
  async function resumeSession(session, button, { resumeVoice = true, wakeOnStart = false } = {}) {
    stopPreview();
    if (framed) window.IllustratedFrame?.end();
    captureRequests?.reset(); recap?.clear();
    el('conversationResume').hidden = true; conversation.stop();
    void releaseOpen();
    const epoch = conversation.epoch;
    if (button) button.disabled = true;
    el('conversationStatus').textContent = 'Loading the conversation…';
    try {
      const data = await api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/history`);
      if (epoch !== conversation.epoch) return;
      conversation.session = data.session; privacyChoice.restore(data.session); privacyBackend = null; renderPrivacy(); workflow?.follow(data.session.sessionId); work?.follow(data.session.sessionId);
      drafts.clear();
      const saved = data.session;
      if (saved.persona && !personas.some(p => p.id === saved.persona.id)) { personas.push(saved.persona); picker.add(new Option(saved.persona.name, saved.persona.id)); }
      if (!agents.some(agent => agent.id === (saved.agentId || 'main'))) {
        agents.push({ id: saved.agentId, name: saved.agentId }); agentPicker.add(new Option(saved.agentId, saved.agentId));
      }
      agentPicker.value = saved.agentId || 'main';
      backendPicker.value = engines.choose(runtime, family, saved.backend);
      picker.value = saved.persona?.id || 'nestor'; open.checked = !!saved.inference?.open;
      language.value = P.profile(data.session.voice).language;
      transcript.replaceChildren(); partial = null; clearBoard(); brain.reset();
      (data.turns || []).forEach(turn => {
        if (turn.inputText) { const asked = message('user', turn.inputText, false, null, turn.attachments); const id = turn.clientTurnId || turn.traceId; if (id && !family) asked.dataset.turn = id; }
        if (turn.replyText || ConversationWritten.valid(turn.written)) {
          const name = turn.speakerAgentId ? ConversationTeam.memberName(team, agents, turn.speakerAgentId) : '';
          const row = message('assistant', turn.replyText, turn.interrupted, null, [], name, turn.clientTurnId);
          WrittenReply.render(row, turn, { language: language.value }); replyReplay?.bind(row, turn);
        }
        board.restore((turn.display || []).map(block => {
          const card = mathCard(block, data.session, turn.clientTurnId);
          return card !== block && turn.mathValues?.[block.id] ? { ...card, values: turn.mathValues[block.id] } : card;
        }), turn);
      });
      workflow?.restore(data.session.sessionId, data.turns || []);
      if (data.turns?.length >= data.policy?.maximumDisplayedTurns && saved.turnCount > data.turns.length) {
        const earlier = document.createElement('p'); earlier.className = 'conversation-earlier';
        earlier.textContent = `The ${data.turns.length} most recent messages are shown; older ones remain saved.`;
        transcript.prepend(earlier);
      }
      void ConversationImages.resume(`${sessionBase}/${encodeURIComponent(data.session.sessionId)}`, block => { if (!board.has(`image:${block.operation.id}`)) board.add(block, { recovered: true }); },
        { current: () => conversation.session?.sessionId === data.session.sessionId }); // starting voice moves the epoch
      personalNotes.show(data.turns?.at(-1)?.personalContinuity);
      showTools(data.turns?.at(-1)?.toolEvidence);
      showExecution(data.turns?.at(-1));
      void recap?.refresh();
      describe(); conversation.show('paused'); setHistoryOpen(false); el('conversationStart').focus();
      if (!resumeVoice) return;
      if (wakeOnStart && microphoneWanted && epoch === conversation.epoch) return startVoice({ automatic: true, wakeOnStart });
      const permission = await navigator.permissions?.query({ name: 'microphone' }).catch(() => null);
      if (microphoneWanted && permission?.state === 'granted' && epoch === conversation.epoch) void startVoice({ automatic: true });
    } catch (error) { if (epoch === conversation.epoch) el('conversationStatus').textContent = error.message; }
    finally { if (button) button.disabled = false; }
  }
  async function loadRecent(request) {
    const recent = el('conversationRecent'); recent.textContent = 'Loading conversations…';
    try {
      const { sessions } = await api(sessionBase + '/recent?limit=5' + (family ? '' : '&preview=true'));
      if (request !== historyRequest) return;
      recent.replaceChildren();
      for (const session of (sessions || [])) {
        const personaName = session.persona?.name || "Nestor";
        const button = document.createElement('button'); button.type = 'button'; button.className = 'button conversation-history-item';
        const preview = session.lastTurn?.inputPreview || session.lastTurn?.replyPreview || '';
        const customLabel = session.label && session.label !== personaName ? session.label : '';
        button.innerHTML = '<strong></strong><span class="conversation-history-preview"></span><span class="conversation-history-meta"></span><span class="conversation-history-date"></span>';
        button.querySelector('strong').textContent = customLabel || preview || personaName;
        const previewNode = button.querySelector('.conversation-history-preview');
        previewNode.textContent = preview; previewNode.hidden = !customLabel || !preview;
        button.querySelector('.conversation-history-meta').textContent = (family ? 'Family' : 'Super Dad') + ' · ' + personaName.split(' ·')[0];
        const stamp = session.lastTurnAt || session.createdAt, date = stamp ? new Date(stamp) : null;
        const when = date && Number.isFinite(date.getTime()) ? date.toLocaleString('en-CA', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Date unavailable';
        const count = Number.isFinite(session.turnCount) ? ' · ' + session.turnCount + (session.turnCount === 1 ? ' message' : ' messages') : '';
        button.querySelector('.conversation-history-date').textContent = when + count;
        button.onclick = () => resumeSession(session, button);
        const item = document.createElement('div'); item.className = 'conversation-history-entry';
        item.append(button);
        if (!family) {
          const actions = document.createElement('div'); actions.className = 'conversation-history-actions';
          const download = document.createElement('a'); download.className = 'button'; download.textContent = 'Export';
          download.href = `${sessionBase}/${encodeURIComponent(session.sessionId)}/export`; download.download = 'agentx-conversation.json';
          const erase = document.createElement('button'); erase.type = 'button'; erase.className = 'button'; erase.textContent = 'Delete';
          erase.onclick = async () => {
            if (!window.confirm('Delete this conversation and its files in AgentX? Memories saved separately and copies in external services are kept.')) return;
            erase.disabled = true;
            try {
              await api(`${sessionBase}/${encodeURIComponent(session.sessionId)}`, { method: 'DELETE', body: JSON.stringify({ confirmation: 'DELETE CONVERSATION' }) });
              if (conversation.session?.sessionId === session.sessionId) el('conversationNew').click();
              setHistoryOpen(true);
            } catch (error) { el('conversationStatus').textContent = error.message; erase.disabled = false; }
          };
          actions.append(download, erase); item.append(actions);
        }
        recent.append(item);
      }
      if (!recent.children.length) recent.textContent = 'No conversation to resume yet.';
    } catch {
      if (request === historyRequest) recent.textContent = 'Recent conversations are unavailable. Close and reopen the history to try again.';
    }
  }
  // Super Dad offers its latest conversation on every device, so an exchange
  // started on the phone continues on the PC with one tap (#120). Famille does not.
  const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
  async function offerResume() {
    const card = el('conversationResume');
    try {
      const { sessions = [] } = await api(sessionBase + '/recent?limit=1&preview=true');
      const [latest] = sessions, at = Date.parse(latest?.lastTurnAt || '');
      if (!latest || !Number.isFinite(at) || Date.now() - at > RESUME_WINDOW_MS
        || conversation.session?.sessionId === latest.sessionId || transcript.querySelector('.conversation-message')) return;
      const minutes = Math.max(1, Math.round((Date.now() - at) / 60000));
      card.innerHTML = '<p><strong>Resume the last conversation</strong> <span class="muted"></span></p>'
        + '<p class="conversation-resume-preview"></p><div class="conversation-resume-actions">'
        + '<button type="button" class="button primary">Resume</button><button type="button" class="button">Dismiss</button></div>';
      card.querySelector('.muted').textContent = '· ' + (minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`);
      card.querySelector('.conversation-resume-preview').textContent = latest.lastTurn?.inputPreview || latest.lastTurn?.replyPreview || '';
      const [resume, dismiss] = card.querySelectorAll('button');
      resume.onclick = () => resumeSession(latest, resume);
      dismiss.onclick = () => { card.hidden = true; };
      card.hidden = false;
    } catch { card.hidden = true; }
  }
  if (!family && !profileTest) void offerResume();
  if (!family && engines.available(runtime, false).includes('openclaw')) quickAgents = ConversationTeam.mountSwitcher({
    hosts: [el('conversationAgentQuick'), avatar?.agentSwitcherHost], list: team, signal: voiceEvents.signal,
    current: currentMember,
    maySwitch: (afterRecognition = false) => !textBusy && !privacyChoice.snapshot().ephemeral
      && !drafts.hasFiles() && !el('conversationMessage').value.trim() && !avatar?.hasDraft?.()
      && (afterRecognition || ['idle', 'paused', 'listening', 'error'].includes(conversation.state)),
    async openMember(member, { nestor, microphoneOn, button, spoken }) {
      const main = member.agentId === 'main';
      if (main && nestor?.session) return resumeSession(nestor.session, button, { resumeVoice: microphoneOn, wakeOnStart: spoken });
      el('conversationNew').click();
      open.checked = false;
      const backend = main ? engines.choose(runtime, false, nestor?.backend || runtime.defaultBackend) : 'openclaw';
      selectMember({ ...member, personaId: main ? nestor?.personaId || member.personaId : member.personaId }, backend);
      if (microphoneOn) return startVoice({ automatic: spoken, wakeOnStart: spoken });
    },
    onError: error => { el('conversationStatus').textContent = error.message; }
  });
  if (autoStart && microphoneWanted) {
    const epoch = conversation.epoch;
    await ConversationSettings.startVoiceOnArrival({ waitForVisible: family, signal: voiceEvents.signal,
      current: () => microphoneWanted && voiceHost.isConnected && epoch === conversation.epoch,
      start: () => startVoice({ automatic: true }), status: el('conversationStatus'), french: () => language.value === 'fr',
      microphoneLabel: () => el('conversationStart').textContent });
  } else if (autoStart && !microphoneWanted) conversation.show('paused');
  idlePhotos = window.NestorIdlePhotos?.mount({ host: app.querySelector('.conversation-toolbar'), api, space,
    standby: () => !!conversation.selection?.wakeWord && !conversation.wake.active(),
    busy: ({ recognizing = false } = {}) => textBusy || !!ambient?.busy()
      || !(recognizing ? ['idle', 'paused', 'listening', 'hearing', 'transcribing'] : ['idle', 'paused', 'listening']).includes(conversation.state)
      || !el('conversationSettings').hidden || !!document.querySelector('dialog[open]')
      || !!el('conversationMessage').value.trim(),
    controls: {
      Settings: () => { if (el('conversationSettings').hidden) el('conversationSettingsToggle').click(); },
      Flow: () => { if (family) return el('conversationWorkshop').click(); el('conversationPipeline').open = true; diagnosticFlow.querySelectorAll('details').forEach(node => { node.open = true; }); diagnosticFlow.scrollIntoView({ block: 'start' }); },
      'Diagnostic micro': () => el('conversationWorkshop').click(),
      'Micro · activer / pause': () => el('conversationStart').click()
    }
  });
  window.addEventListener('pagehide', event => { if (event.persisted) idlePhotos?.activity(); else { idlePhotos?.dispose(); ambient?.dispose(); frames?.dispose(); } });
  enteringSpace = false;
  conversation.show(conversation.state, el('conversationStatus').textContent);

};
