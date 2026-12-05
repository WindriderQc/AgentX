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
    if (!shared?.Conversation || !speech || !settings || !env.AgentXSpeechLadder) throw new Error('Voice is unavailable on this page.');
    let personas = null, pending = null, latestTimings = {}, playbackMetrics = {};
    const prefs = () => settings.read(SCOPE);
    const selection = () => { const p = prefs(); return { language: p.language, wakeWord: false, interruption: p.interruption === true }; };

    async function loadPersonas() {
      if (personas) return personas;
      try {
        const response = await fetchImpl('/api/voice-personas/catalog', { credentials: 'same-origin' });
        const body = await response.json().catch(() => ({}));
        personas = response.ok ? (body.data || body).personas || [] : [];
      } catch { personas = []; }
      return personas;
    }

    async function transcribe(blob, language, signal) {
      const body = new env.FormData();
      body.append('file', blob, 'playground.wav');
      body.append('language', speech.transcriptionLanguage(language));
      const response = await fetchImpl('/api/voix/transcribe', { method: 'POST', credentials: 'same-origin', body, signal });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) throw new Error(payload.message || `Transcription failed (${response.status}).`);
      const value = payload.data || payload;
      return typeof value === 'object' ? value : { text: String(value || '') };
    }

    const ladder = env.AgentXSpeechLadder.createSpeechLadder({
      request: ({ text, language, choice }, signal) => fetchImpl('/api/voix/synthesize/stream', {
        method: 'POST', signal, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language, tts_provider: choice.provider, voice: choice.voice || '', native_defaults: choice.native_defaults === true })
      }),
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
      transcribe,
      // The chat renders the user and assistant turns itself.
      message() {},
      async turn(_session, text, signal, onDelta, { turnId } = {}) {
        const { language, voice, interruption, capture } = prefs();
        const requestedVoice = { voiceLanguage: language, voiceChoice: voice || 'Persona default',
          interruption, ...capture };
        const current = pending = Promise.resolve().then(() => sendTurn(text, { signal, onDelta, turnId, requestedVoice }));
        try { return await current; } finally { if (pending === current) pending = null; }
      },
      // Speaking over the reply stops the stream; the chat records it as stopped.
      async interrupt() { stopTurn(); await pending?.catch(() => {}); return { stopped: true }; },
      async synthesize(reply, signal) {
        const p = prefs(), language = speech.normalizeSpeechLanguage(reply.language) || 'fr';
        const choices = speechChoices({ personas: await loadPersonas(), personaId: personaId(), language, voice: language === p.language ? p.voice : '' }, env.PersonaPresentation);
        return ladder.speak({ text: reply.text, language, choices, after: reply.after }, signal);
      },
      warm: () => fetchImpl('/api/voix/warm', { method: 'POST', credentials: 'same-origin' }),
      transcriptionDone: (_turnId, values) => { latestTimings = values || {}; },
      timings: async (_session, turnId, values) => {
        latestTimings = values || {};
        const spans = env.AgentXVoiceTimeline?.summarizeTimings(latestTimings) || {};
        const timings = { firstSignalMs: spans.replyEstimateMs, sttMs: latestTimings.sttServer,
          ttsMs: spans.synthesisHeadersMs, silenceMs: spans.endpointMs, sentenceMs: spans.sentenceMs };
        const metrics = Object.fromEntries(Object.entries(timings).filter(([,v]) => Number.isFinite(v) && v >= 0));
        if (turnId && env.document) env.document.dispatchEvent(new env.CustomEvent('agentx:playground-receipt', {
          detail: { turnId, channel: 'voice', metrics, playbackOutcome: latestTimings.playbackOutcome }
        }));
      },
    }, changed);

    return {
      conversation,
      selection,
      personas: loadPersonas,
      measurements: () => ({ ...latestTimings, ...playbackMetrics }),
      active: () => !RESTING.includes(conversation.state),
      async start() { await loadPersonas(); return conversation.start(selection()); },
      pause: () => conversation.stop(true),
      applyPreferences() { const s = selection(); conversation.setLanguage(s.language); conversation.setInterruption(s.interruption); },
    };
  }

  const LABELS = {
    idle: 'Voice', paused: 'Voice', error: 'Voice unavailable', reviewing: 'Resume voice',
    starting: 'Opening mic…', resuming: 'Listening…', listening: 'Listening', hearing: 'Hearing…',
    transcribing: 'Transcribing…', thinking: 'Thinking…', waiting: 'Waiting…', preparing: 'Preparing speech…',
    speaking: 'Speaking', recovering: 'Recovering…'
  };

  function mount({ button, flowButton, status, sendTurn, stopTurn, personaId, onError = () => {} }) {
    if (!button || !root.AgentXVoice?.Conversation || !root.isSecureContext) return null;
    let workshop = null, controller;
    const render = (phase, detail) => {
      const resting = RESTING.includes(phase);
      button.dataset.state = phase;
      button.setAttribute('aria-pressed', String(!resting));
      button.querySelector('span').textContent = LABELS[phase] || 'Voice';
      button.title = resting ? 'Talk with the selected model and persona' : 'Pause voice (the chat keeps every turn)';
      if (status) status.textContent = phase === 'error' ? detail || 'Voice unavailable' : detail || '';
      if (phase === 'error' && detail) onError(detail);
      // The page's pipeline strip follows the same phases as the workshop.
      root.document.dispatchEvent(new root.CustomEvent('agentx:playground-voice', { detail: { phase, measurements: controller?.measurements() || {} } }));
      workshop?.refresh?.();
    };
    try { controller = create({ sendTurn, stopTurn, personaId, changed: render }); }
    catch { return null; }
    async function showFlow() {
      if (workshop?.dialog?.open || !root.AgentXVoiceWorkshop) return;
      workshop = await root.AgentXVoiceWorkshop.open({
        scope: SCOPE, docked: true, conversation: controller.conversation, selection: controller.selection,
        personas: await controller.personas(), measurements: controller.measurements,
        onSaved: () => controller.applyPreferences()
      });
      workshop?.dialog?.addEventListener('close', () => { workshop = null; }, { once: true });
    }
    button.addEventListener('click', async () => {
      if (controller.active()) { controller.pause(); return; }
      // The page's pipeline strip shows the turn; the workshop opens from Diagnostic only.
      await controller.start();
    });
    flowButton?.addEventListener('click', () => { if (workshop?.dialog?.open) workshop.close(); else void showFlow(); });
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
