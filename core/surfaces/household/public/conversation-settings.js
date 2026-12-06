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
  function mount({ panel, toggle, engine, newButton, startNew }) {
    function setOpen(visible) {
      panel.hidden = !visible;
      toggle.setAttribute('aria-expanded', String(visible));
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
  window.ConversationSettings = { mount, voiceStatus, renderMicrophone, startVoiceOnArrival, watchVisibility, canReopenFamilyDevice };
}());
