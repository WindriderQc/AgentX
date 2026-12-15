/* Playground voice: Core's browser voice loop over the Playground's own chat turn.
   The Playground keeps model, host, persona and history; audio is never kept. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentXPlaygroundVoice = api;
})(typeof window === 'undefined' ? globalThis : window, function (root) {
  'use strict';
  const SCOPE = 'playground';
  const RESTING = ['idle', 'paused', 'error', 'reviewing'];

  // Voices to try for the selected Playground persona: an explicit Playground
  // choice first, then the persona's catalog voice, then the browser's own voice.
  function speechChoices({ personas = [], personaId, language, voice }, P = root.PersonaPresentation) {
    const persona = personas.find(item => item.id === personaId) || null;
    const selections = voice ? { [language]: voice } : {};
    return P ? P.speechChoices(persona, language, { selections }) : [];
  }

  function create({
    sendTurn, stopTurn = () => {}, personaId = () => '', changed = () => {},
    env = root, fetchImpl = (...args) => env.fetch(...args)
  }) {
    const shared = env.AgentXVoice, speech = env.NestorSpeech, settings = env.AgentXVoiceSettings;
    if (!shared?.Conversation || !speech || !settings || !env.AgentXSpeechLadder || !env.AgentXVoiceTransport) throw new Error('Voice is unavailable on this page.');
    let startEpoch = 0, personas = null, pending = null, latestTimings = {}, playbackMetrics = {};
    const prefs = () => settings.read(SCOPE);
    const selection = () => { const p = prefs(); return { language: p.language, wakeWord: false, interruption: p.interruption }; };

    async function loadPersonas() {
      if (personas) return personas;
      try {
        const response = await fetchImpl('/api/voice-personas/catalog', { credentials: 'same-origin' });
        const body = await response.json().catch(() => ({}));
        personas = response.ok ? (body.data || body).personas || [] : [];
      } catch { personas = []; }
      return personas;
    }

    const transport = env.AgentXVoiceTransport.create({ env, fetchImpl });
    const ladder = env.AgentXSpeechLadder.createSpeechLadder({
      request: transport.requestSpeech,
      deviceVoice: () => Boolean(env.speechSynthesis),
      unavailable: 'Speech is unavailable. The complete answer stays in the chat.'
    });

    const conversation = new shared.Conversation({
      holdingDelayMs: null,
      openAudio: (signal, failed, options) => shared.openAudio(signal, failed, {
        ...options, captureScope: SCOPE, observeSpeech: true,
        onPlaybackMetrics: metrics => { playbackMetrics = metrics || {}; }
      }),
      // The Playground conversation is the session; this handle only names the loop.
      createSession: async () => ({ surface: SCOPE, ephemeral: true }),
      transcribe: transport.transcribe,
      transcribeEarly: transport.transcribe,
      // The chat renders the user and assistant turns itself.
      message() {},
      async turn(_session, text, signal, onDelta, { turnId, onSayEnd } = {}) {
        const { language, voice, interruption, capture } = prefs();
        const requestedVoice = { voiceLanguage: language, voiceChoice: voice || 'Persona default',
          interruption, ...capture };
        const current = pending = Promise.resolve().then(() => sendTurn(text, { signal, onDelta, onSayEnd, turnId, requestedVoice }));
        try { return await current; } finally { if (pending === current) pending = null; }
      },
      // Speaking over the reply stops the stream; the chat records it as stopped.
      async interrupt() {
        const spokenRequest = pending;
        if (spokenRequest) { stopTurn(); await spokenRequest.catch(() => {}); }
        return { stopped: true };
      },
      async synthesize(reply, signal) {
        const p = prefs(), language = speech.normalizeSpeechLanguage(reply.language) || 'fr';
        const choices = speechChoices({ personas: await loadPersonas(), personaId: personaId(), language, voice: p.selections?.[language] || (language === p.language ? p.voice : '') }, env.PersonaPresentation);
        return ladder.speak({ text: reply.text, language, choices, after: reply.after }, signal);
      },
      warm: transport.warm,
      transcriptionDone: (_turnId, values) => { latestTimings = values || {}; },
      timings: async (_session, turnId, values) => {
        latestTimings = values || {};
        const receipt = env.AgentXVoiceTimeline?.comparisonReceipt(latestTimings);
        if (receipt && turnId && env.document) env.document.dispatchEvent(new env.CustomEvent('agentx:playground-receipt', {
          detail: { turnId, channel: 'voice', ...receipt }
        }));
      },
    }, changed);

    return {
      conversation,
      selection,
      personas: loadPersonas,
      measurements: () => ({ ...latestTimings, ...playbackMetrics }),
      active: () => !RESTING.includes(conversation.state),
      async start() {
        const attempt = ++startEpoch;
        await loadPersonas();
        if (attempt === startEpoch) return conversation.start(selection());
      },
      pause() { ++startEpoch; conversation.stop(true); },
      applyPreferences() { const s = selection(); conversation.setLanguage(s.language); conversation.setInterruption(s.interruption); },
    };
  }

  const LABELS = {
    idle: 'Voice', paused: 'Voice', error: 'Voice unavailable', reviewing: 'Resume voice',
    starting: 'Opening mic…', resuming: 'Listening…', listening: 'Listening', hearing: 'Hearing…',
    transcribing: 'Transcribing…', thinking: 'Thinking…', waiting: 'Waiting…', preparing: 'Preparing speech…',
    speaking: 'Speaking', recovering: 'Recovering…'
  };

  function mount({ button, flowButton, interruption, status, sendTurn, stopTurn, personaId, onError = () => {} }) {
    if (!button || !root.AgentXVoice?.Conversation || !root.isSecureContext) return null;
    let workshop = null, controller, workshopEpoch = 0;
    const render = (phase, detail) => {
      const resting = RESTING.includes(phase);
      button.dataset.state = phase;
      button.setAttribute('aria-pressed', String(!resting));
      button.querySelector('span').textContent = LABELS[phase] || 'Voice';
      button.title = resting ? 'Talk with the selected model and persona' : 'Pause voice (the chat keeps every turn)';
      let hint = detail || '';
      if (phase === 'speaking' && !hint) {
        const loop = controller?.conversation;
        if (loop?.selection?.interruption === false) hint = 'Spoken Stop is off. Enable “Interrompre en parlant” below the microphone, or press Speaking to pause.';
        else if (loop?.audio?.canInterrupt === false) hint = 'This microphone has no confirmed echo cancellation. Press Speaking to pause.';
      }
      if (status) status.textContent = hint || (phase === 'error' ? 'Voice unavailable' : '');
      if (phase === 'error' && detail) onError(detail);
      // The page's pipeline strip follows the same phases as the workshop.
      root.document.dispatchEvent(new root.CustomEvent('agentx:playground-voice', { detail: { phase, measurements: controller?.measurements() || {} } }));
      workshop?.refresh?.();
    };
    try { controller = create({ sendTurn, stopTurn, personaId, changed: render }); }
    catch { return null; }
    if (interruption) {
      root.AgentXVoiceSettings.bindInterruption(interruption, enabled => {
        controller.conversation.setInterruption(enabled);
        if (controller.conversation.state === 'speaking') render('speaking');
      }, error => { if (status) status.textContent = error.message; });
      interruption.parentElement.hidden = false;
    }
    async function showFlow() {
      if (workshop?.dialog?.open || !root.AgentXVoiceWorkshop) return;
      const attempt = ++workshopEpoch, personas = await controller.personas();
      if (attempt !== workshopEpoch) return;
      const opened = await root.AgentXVoiceWorkshop.open({
        scope: SCOPE, docked: true, conversation: controller.conversation, selection: controller.selection,
        personas, measurements: controller.measurements,
        onSaved: () => controller.applyPreferences()
      });
      if (attempt !== workshopEpoch) { opened?.close?.(); return; }
      workshop = opened;
      workshop?.dialog?.addEventListener('close', () => { if (workshop === opened) workshop = null; }, { once: true });
    }
    button.addEventListener('click', async () => {
      if (controller.active()) { controller.pause(); return; }
      // The page's pipeline strip shows the turn; the workshop opens from Diagnostic only.
      await controller.start();
    });
    flowButton?.addEventListener('click', () => { if (workshop?.dialog?.open) workshop.close(); else void showFlow(); });
    root.document.addEventListener('agentx:playground-audio-handoff', () => {
      ++workshopEpoch;
      workshop?.close?.();
      controller.pause();
    });
    root.document.addEventListener('visibilitychange', () => { if (root.document.hidden) controller.pause(); });
    root.addEventListener('pagehide', controller.pause);
    root.AgentXPlaygroundAvatar?.mount(button, () => controller.conversation.audio?.readSpeechSample?.());
    button.hidden = false;
    if (flowButton) flowButton.hidden = false;
    render('idle');
    return controller;
  }

  return { create, mount, speechChoices, SCOPE };
});
