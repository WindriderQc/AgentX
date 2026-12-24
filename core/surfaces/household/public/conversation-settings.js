/* Keep the conversation settings and engine choice reachable on small screens. */
(function () {
  'use strict';
  const english = {
    idle: 'Ready to listen.', starting: 'Turning on the microphone…', listening: 'Listening…', hearing: 'Listening…',
    transcribing: 'One moment…', waiting: 'Finishing the previous answer…', paused: 'Mic off.', error: 'Conversation paused.',
    reviewing: 'Mic off for replay.', resuming: 'Resuming after playback…'
  };
  const french = {
    idle: 'Prêt. Activez le micro pour parler.', starting: 'Activation du micro…', listening: 'À l’écoute…', hearing: 'Je vous écoute…',
    transcribing: 'Reconnaissance en cours…', waiting: 'Fin de la réponse précédente…', paused: 'Micro coupé.',
    error: 'La voix est arrêtée. Appuyez sur Reprendre.', reviewing: 'Micro en pause. Réécoutez ou appuyez sur Reprendre.',
    resuming: 'Reprise après la réécoute…', recovering: 'Reprise de l’écoute en attente…'
  };
  function voiceStatus(state, fr, name) {
    if (state === 'thinking') return fr ? `${name} prépare sa réponse…` : `${name} is thinking…`;
    if (state === 'preparing') return fr ? `Préparation de la voix de ${name}…` : `Preparing ${name}’s voice…`;
    if (state === 'speaking') return fr ? `${name} répond…` : `${name} is answering…`;
    return (fr ? french : english)[state];
  }
  function renderMicrophone(button, { state, fr, name, family, hasSession, textBusy, enteringSpace }) {
    const active = !['idle', 'paused', 'error', 'reviewing'].includes(state);
    const voice = family ? (fr ? 'la voix' : 'voice') : (fr ? `la voix de ${name}` : `${name}’s voice`);
    button.disabled = textBusy && !active;
    button.hidden = enteringSpace && !active;
    button.textContent = active ? (fr ? `Pause de ${voice}` : `Pause ${voice}`)
      : hasSession ? (fr ? `Reprendre ${voice}` : `Resume ${voice}`)
        : (fr ? `Activer ${name}` : `Turn on ${name}`);
    button.title = active
      ? fr ? 'Arrête le micro et la lecture audio. Les demandes déjà enregistrées restent suivies ci-dessous.'
        : 'Stops the microphone and audio playback. Saved requests remain tracked below.'
      : fr ? 'Active le micro pour continuer la conversation.' : 'Turns on the microphone to continue the conversation.';
    return active;
  }
  function personalProfilePanel(panel, engine, api) {
    if (!api) return () => {};
    const section = document.createElement('section');
    section.className = 'ss-group';
    section.hidden = true;
    section.innerHTML = '<h2 class="ss-title">Nestor · Hermes</h2><p class="ss-note" role="status"></p>'
      + '<details hidden><summary>Local model defaults</summary><p class="ss-note"></p></details>'
      + '<nav class="ss-links" aria-label="Model configuration"><a class="ss-link" href="/api/hermes/control-launch">Open Hermes profile</a>'
      + '<a class="ss-link" href="/models" hidden>Local model settings</a></nav>';
    panel.querySelector('.ss-links').before(section);
    const status = section.querySelector('p');
    const registry = section.querySelector('a[href="/models"]');
    const details = section.querySelector('details');
    let revision = 0;
    async function refresh() {
      const requested = ++revision;
      section.hidden = engine.value !== 'hermes';
      if (section.hidden || panel.hidden) return;
      registry.hidden = true;
      details.hidden = true;
      status.textContent = 'Reading the personal Hermes profile…';
      try {
        const profile = await api('/api/voice-personas/private/hermes-profile');
        if (revision !== requested) return;
        registry.hidden = !profile.coreAlias;
        const parts = [`Hermes profile: ${[profile.provider, profile.model].filter(Boolean).join(' / ') || 'unreported'}.`];
        if (profile.pin?.model) {
          const tokens = profile.pin.context ? ` · ${profile.pin.context.toLocaleString()} tokens` : '';
          parts.push(`Core pin: ${profile.pin.model}${tokens}.`);
          const levels = (profile.pin.thinkingValues || []).map(level => level === false ? 'off' : level === true ? 'on' : level);
          const sampling = Object.entries(profile.pin.samplingDefaults || {}).map(([key, value]) => key + ' ' + value);
          details.hidden = !(levels.length || sampling.length);
          details.querySelector('p').textContent = [levels.length ? 'Available effort: ' + levels.join(', ') : '', sampling.join(' · ')].filter(Boolean).join('. ');
          if (profile.pin.defaultThink != null) parts.push(`Engine default effort: ${profile.pin.defaultThink}.`);
        } else if (profile.coreAlias) parts.push('Core pin unavailable.');
        parts.push('The persona sets the style. Hermes or a qualified tool call can set the effort for a turn.');
        status.textContent = parts.join(' ');
      } catch {
        if (revision === requested) status.textContent = 'The personal Hermes profile is unavailable.';
      }
    }
    engine.addEventListener('change', refresh);
    return refresh;
  }
  function mount({ panel, toggle, engine, newButton, startNew, personalApi }) {
    const refreshProfile = personalProfilePanel(panel, engine, personalApi);
    function setOpen(visible) {
      panel.hidden = !visible;
      toggle.setAttribute('aria-expanded', String(visible));
      void refreshProfile();
      if (!visible) return;
      panel.scrollIntoView({ block: 'start' });
      const rect = engine.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight) engine.scrollIntoView({ block: 'center' });
    }
    toggle.onclick = () => setOpen(panel.hidden);
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      setOpen(false); toggle.focus();
    });
    newButton.onclick = () => {
      startNew();
      setOpen(true);
      engine.focus({ preventScroll: true });
    };
    return { setOpen };
  }
  async function startVoiceOnArrival({ waitForVisible, current, start, status, french, microphoneLabel, signal }) {
    function defer() {
      if (!waitForVisible) return;
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', onVisible);
        void checkPermission();
      };
      document.addEventListener('visibilitychange', onVisible, { signal });
    }
    async function checkPermission() {
      if (!current()) return;
      if (document.hidden) return defer();
      try {
        const permission = await navigator.permissions?.query({ name: 'microphone' });
        if (!current()) return;
        if (document.hidden) return defer();
        if (permission?.state === 'granted') await start();
        else status.textContent = french() ? `Appuyez sur « ${microphoneLabel()} » pour autoriser le micro et le son.` : `Press “${microphoneLabel()}” to allow the mic and sound.`;
      } catch {
        if (current() && !document.hidden) status.textContent = french() ? `Appuyez sur « ${microphoneLabel()} » pour reprendre le micro et le son.` : `Press “${microphoneLabel()}” to set up this device.`;
      }
    }
    return checkPermission();
  }
  // Only a visibility suspension can authorize reopening the same voice session.
  function watchVisibility({ conversation, eligible, wanted, currentHost, start, hide, signal }) {
    let suspended = null, generation = 0;
    document.addEventListener('visibilitychange', async () => {
      const visibility = ++generation;
      if (document.hidden) {
        if (suspended && suspended.epoch === conversation.epoch) return;
        const device = conversation.recovery?.device;
        const session = eligible && wanted() && conversation.session
          && (device || conversation.audio || conversation.state === 'starting') ? conversation.session : null;
        hide();
        suspended = session && conversation.state === 'paused' ? { session, device, epoch: conversation.epoch } : null;
        return;
      }
      const ticket = suspended;
      if (!ticket) return;
      const canReturn = () => !signal.aborted && currentHost() && wanted() && conversation.epoch === ticket.epoch
        && conversation.session === ticket.session && conversation.state === 'paused';
      if (ticket.device) {
        suspended = null;
        if (canReturn()) conversation.recovery.resumeDevice(ticket.device);
        return;
      }
      let permission;
      try { permission = await navigator.permissions?.query({ name: 'microphone' }); } catch {}
      if (visibility !== generation || ticket !== suspended || document.hidden) return;
      suspended = null;
      if (permission?.state === 'granted' && canReturn()) {
        await start({ automatic: true });
      }
    }, { signal });
  }
  async function canReopenFamilyDevice(deviceId) {
    const grant = await navigator.permissions?.query({ name: 'microphone' });
    const selected = window.AgentXVoiceSettings?.inputDevice('family');
    return grant?.state === 'granted' && !document.hidden && (!selected || selected === deviceId);
  }
  function describeListening(el, wake, family) {
    el('conversationListeningHint').textContent = wake.checked ? 'Say “Hey/Eille/Oh/Ah/Yo Nestor”, then speak naturally.' : 'Open conversation: speak freely while the mic is on.';
    el('conversationWakeHint').textContent = wake.checked ? 'Say “Hey Nestor” to begin and “Bye-bye Nestor” for standby.' : 'The microphone listens while it is on.';
  }
  // The closed Settings button still shows the modes in force.
  function summary(el, backend, family, wake, language, open, privacyChoice, ocPicker) {
    const parts = backend === 'opencode' ? ['OpenCode', ocPicker?.summary()].filter(Boolean) : family || backend === 'hermes' ? [] : [open.checked ? 'Abliterated' : 'Standard'];
    parts.push(wake.checked ? 'Hey Nestor' : 'Open mic', language.value.toUpperCase());
    if (!family && privacyChoice.snapshot().ephemeral) parts.push('Éphémère');
    el('conversationSettingsSummary').textContent = parts.join(' · ');
    el('conversationSettingsToggle').dataset.abliterated = String(!family && open.checked && backend !== 'hermes');
  }
  function exportLink(sessionBase, session) {
    const download = document.createElement('a'); download.className = 'button'; download.textContent = 'Export';
    download.href = `${sessionBase}/${encodeURIComponent(session.sessionId)}/export`; download.download = 'agentx-conversation.json';
    return download;
  }
  function historyActions(sessionBase, session, readOnly) {
    const actions = document.createElement('div'); actions.className = 'conversation-history-actions';
    const desktop = session.backend === 'opencode' && !readOnly && window.OpenCodeDesktop.link(session.openCodeSessionId);
    if (desktop) actions.append(desktop);
    actions.append(exportLink(sessionBase, session));
    return actions;
  }
  function historyLimit(container, { session, turns, policy }) {
    if (turns?.length >= policy?.maximumDisplayedTurns && session.turnCount > turns.length) {
      const earlier = document.createElement('p'); earlier.className = 'conversation-earlier';
      earlier.textContent = `The ${turns.length} most recent messages are shown; older ones remain saved.`;
      container.prepend(earlier);
    }
  }
  function historyButton(session, family) {
    const personaName = session.persona?.name || "Nestor";
    const button = document.createElement('button'); button.type = 'button'; button.className = 'button conversation-history-item';
    const preview = session.lastTurn?.inputPreview || session.lastTurn?.replyPreview || '';
    const customLabel = session.label && session.label !== personaName ? session.label : '';
    button.innerHTML = '<strong></strong><span class="conversation-history-preview"></span><span class="conversation-history-meta"></span><span class="conversation-history-date"></span>';
    button.querySelector('strong').textContent = customLabel || preview || personaName;
    const previewNode = button.querySelector('.conversation-history-preview');
    previewNode.textContent = preview; previewNode.hidden = !customLabel || !preview;
    button.querySelector('.conversation-history-meta').textContent = (family ? 'Family' : 'Super Dad') + ' · ' + personaName.split(' ·')[0] + (session.backend === 'opencode' ? ' · OpenCode · ' + (session.openCodeModel || 'ancien fil') + ' · ' + session.sessionId.slice(-8) : '');
    if (session.readOnly) button.querySelector('.conversation-history-meta').textContent += ' · Lecture seule';
    const stamp = session.lastTurnAt || session.createdAt, date = stamp ? new Date(stamp) : null;
    const when = date && Number.isFinite(date.getTime()) ? date.toLocaleString('en-CA', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Date unavailable';
    const count = Number.isFinite(session.turnCount) ? ' · ' + session.turnCount + (session.turnCount === 1 ? ' message' : ' messages') : '';
    button.querySelector('.conversation-history-date').textContent = when + count;
    return button;
  }
  // Show only a tentative local caption. The conversation loop alone decides
  // when to accept speech, run a command, or submit the final transcript.
  function liveCaption({ status, current, french }) {
    let generation = 0, firstAt;
    return {
      firstCaptionAt: () => firstAt,
      reset() { generation++; firstAt = undefined; },
      observe(request, signal) {
        const version = generation;
        if (!request) return request;
        Promise.resolve(request).then(result => {
          const conversation = current(), capture = window.AgentXVoiceCapture;
          if (version !== generation || signal.aborted || document.hidden || conversation.state !== 'hearing') return;
          const raw = String(typeof result === 'string' ? result : result?.text || '').trim();
          const armed = conversation.selection?.wakeWord && !conversation.captureFollowup;
          const text = capture.addressedText(raw) ?? (armed ? '' : raw);
          const language = capture.standbyLanguage(conversation.selection?.language, conversation.session);
          if (!text || capture.isSubtitleArtifact(text) || capture.isStandbyControl(text, language) || capture.isStopControl(text)) return;
          const excerpt = text.length > 140 ? '…' + text.slice(-139) : text;
          status.textContent = (french() ? 'Transcription provisoire · ' : 'Live draft · ') + excerpt;
          firstAt ??= window.performance?.now?.() ?? Date.now();
        }).catch(() => {});
        return request;
      }
    };
  }
  window.ConversationSettings = { liveCaption, historyButton, historyActions, historyLimit, exportLink, summary, describeListening, mount, voiceStatus, renderMicrophone, startVoiceOnArrival, watchVisibility, canReopenFamilyDevice };
}());
