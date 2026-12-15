/* Local capture recovery. A Family device retry retains the session and requests its exact input. */
(function (root) {
  'use strict';
  const RETRY_DELAY_MS = 2000, MAX_RECOGNITION_RECOVERIES = 2;
  const transient = error => error?.name !== 'AbortError' && (
    [408, 429, 502, 503, 504].includes(Number(error?.status))
    || error?.name === 'TypeError' && /network|fetch|load failed/i.test(error.message || ''));

  class VoiceRecovery {
    constructor(conversation) { this.c = conversation; this.reset(); }
    english() { return (this.c.selection || this.c.startSelection)?.language === 'en'; }
    captureMessage() {
      return this.english()
        ? 'Continuous sound exceeded the capture limit. No message was sent to Nestor. Waiting for silence; Pause still turns off the mic.'
        : 'Son continu : limite de capture atteinte. Aucun message envoyé à Nestor. En attente de silence ; Pause coupe toujours le micro.';
    }
    readyMessage() {
      return this.english() ? (this.c.selection?.wakeWord ? 'Mic ready — say “Hey Nestor”.' : 'Mic ready. You can speak.')
        : this.c.selection?.wakeWord ? 'Micro prêt — dites « Hey Nestor ».' : 'Micro prêt. Vous pouvez parler.';
    }
    reset(device = null) { clearTimeout(this.deviceTimer); this.device = device; this.cancelRecognition(); this.captureWaiting = false; this.failures = 0; }
    fail(error) {
      const deviceId = this.c.audio?.deviceId;
      this.c.stop(false, '', { forget: false });
      if (!this.reopen(error, deviceId)) this.c.show('error', this.failureMessage(error));
    }
    reopen(error, deviceId) {
      const c = this.c, session = c.session;
      if (!['VOICE_DEVICE_DISCONNECTED', 'VOICE_CONTEXT_PAUSED'].includes(error?.code)
          || !session || !deviceId || ['default', 'communications'].includes(deviceId)
          || !c.io.canReopenDevice || c.io.canResumeRecognition?.() !== true
          || this.lastDeviceRetry && this.lastDeviceRetry.sessionId === session.sessionId && Date.now() - this.lastDeviceRetry.at < 60000) return false;
      this.resumeDevice({ session, deviceId, error, selection: c.io.selectedInputDevice?.(), attempts: 0 });
      return true;
    }
    deviceCheckError() {
      return Object.assign(new Error('Check microphone permission and the selected input, then press Resume.'), { code: 'VOICE_REOPEN_INELIGIBLE' });
    }
    async allowed(device) {
      const c = this.c;
      return await c.io.canReopenDevice(device.deviceId) && c.io.canResumeRecognition() === true
        && device.selection === c.io.selectedInputDevice?.();
    }
    resumeDevice(device) {
      const c = this.c, epoch = c.epoch, { error, session, deviceId } = device;
      this.device = device;
      const current = () => this.device === device && c.epoch === epoch && c.session === session && c.state === 'recovering';
      const failed = (cause = error) => {
        if (!current()) return;
        this.device = null;
        c.show('error', this.failureMessage(cause));
      };
      const reason = error.code === 'VOICE_DEVICE_DISCONNECTED'
        ? (this.english() ? 'Microphone disconnected.' : 'Micro déconnecté.')
        : (this.english() ? 'Browser audio suspended.' : 'Audio suspendu par le navigateur.');
      c.show('recovering', reason + (this.english() ? ' Trying the same microphone once.' : ' Une tentative de reprise sur le même micro.'));
      // Only a visibility cancellation can carry a retry here. Allow one replacement opening.
      if (device.attempts >= 2 || c.io.canResumeRecognition() !== true) return failed();
      this.deviceTimer = setTimeout(async () => {
        if (!current()) return;
        this.deviceTimer = setTimeout(() => failed(this.deviceCheckError()), 3000);
        let allowed = false;
        try {
          await device.opening; // An obsolete stream must finish closing before a new request.
          if (current()) allowed = await this.allowed(device);
        } catch {}
        if (!current()) return;
        clearTimeout(this.deviceTimer);
        if (!allowed || c.io.canResumeRecognition() !== true) return failed(this.deviceCheckError());
        this.lastDeviceRetry = { sessionId: session.sessionId, at: Date.now() };
        device.attempts++;
        c.show('paused');
        device.opening = c.start(c.selection, { automatic: true, inputDeviceId: deviceId, deviceRecovery: device });
        await device.opening;
        if (this.device === device && c.state === 'listening') this.device = null;
      }, RETRY_DELAY_MS);
    }
    userInput() { this.cancelRecognition(); }
    cancelRecognition() { clearTimeout(this.pending?.timer); this.pending = null; }
    capture(event, epoch) {
      const c = this.c;
      if (!c.current(epoch)) return;
      if (event.state === 'waiting-silence') {
        this.c.repairs?.reset(); this.cancelRecognition(); this.captureWaiting = true;
        c.dropEarly(); c.speculative.reset(); c.cancelWakeAck(); c.wake.arm(); c.captureFollowup = false;
        const turn = c.activeTurn;
        if (turn && c.owns(turn)) {
          if (turn.candidate?.held) c.audio.resumePlayback?.();
          c.releaseCandidate(turn);
          c.show(turn.replyStarted ? 'speaking' : 'thinking', this.captureMessage());
        } else c.show('recovering', this.captureMessage());
      } else if (event.state === 'ready' && this.captureWaiting) {
        this.captureWaiting = false;
        const turn = c.activeTurn;
        if (turn && c.owns(turn)) { turn.monitoring = false; c.monitor(turn); }
        else c.listen(epoch, this.readyMessage());
      }
    }
    recognition(error, epoch) {
      const c = this.c;
      if (typeof c.io.canResumeRecognition !== 'function' || !transient(error)
        || this.failures >= MAX_RECOGNITION_RECOVERIES) return false;
      this.c.repairs?.reset(); this.failures++; this.cancelRecognition();
      c.audio.quiet(); c.dropEarly(); c.speculative.reset(); c.cancelWakeAck(); c.wake.arm(); c.captureFollowup = false;
      const pending = { epoch, audio: c.audio, timer: null };
      this.pending = pending;
      const status = error.status ? ' (HTTP ' + Number(error.status) + ')' : '';
      c.show('recovering', this.english()
        ? 'Speech recognition is unavailable' + status + '. No message sent to Nestor. Waiting to resume fresh listening; Pause cancels recovery.'
        : 'Reconnaissance indisponible' + status + '. Aucun message envoyé à Nestor. Reprise de l’écoute en attente ; Pause annule la reprise.');
      pending.resume = () => {
        if (this.pending !== pending || !c.current(epoch) || c.audio !== pending.audio) return;
        let allowed;
        try { allowed = c.io.canResumeRecognition(); } catch (error) { c.fail(error, epoch); return; }
        if (allowed === null) { c.stop(true); return; }
        // An offline page waits for its online event, not an endless polling loop.
        if (!allowed) { pending.timer = null; return; }
        this.pending = null;
        c.listen(epoch, this.readyMessage());
      };
      pending.timer = setTimeout(pending.resume, Math.max(RETRY_DELAY_MS, Math.min(30000, Number(error.retryAfterMs) || 0)));
      return true;
    }
    retry() { if (this.pending) { clearTimeout(this.pending.timer); this.pending.resume(); } }
    reviewMessage(error) {
      if (this.english()) return 'Speech recognition failed. Mic paused. You may replay the excerpt or press Resume; the failed request is not replayed automatically.';
      const status = error?.status ? ' (HTTP ' + Number(error.status) + ')' : '';
      return 'La reconnaissance a échoué' + status + '. Micro en pause. Vous pouvez réécouter l’extrait ou appuyer sur Reprendre ; aucun renvoi automatique.';
    }
    failureMessage(error) {
      if (this.english()) return error?.message || 'Voice stopped. Press Resume when ready.';
      if (error?.code === 'VOICE_REOPEN_INELIGIBLE') return 'Vérifiez l’autorisation et le micro choisi, puis appuyez sur Reprendre.';
      if (error?.code === 'VOICE_SELECTED_DEVICE_UNAVAILABLE') return 'Le micro choisi est indisponible. Rebranchez-le, ou choisissez et enregistrez un autre micro dans les réglages de l’Atelier vocal, puis appuyez sur Reprendre.';
      if (error?.name === 'NotAllowedError') return 'Le navigateur refuse l’accès au micro ou au son. Vérifiez son autorisation, puis appuyez sur Reprendre.';
      if (error?.name === 'NotFoundError' || error?.code === 'VOICE_DEVICE_DISCONNECTED') return 'Micro introuvable ou déconnecté. Rebranchez-le, puis appuyez sur Reprendre.';
      if (['VOICE_CONTEXT_PAUSED', 'VOICE_AUTOPLAY_BLOCKED'].includes(error?.code)) return 'Le navigateur a suspendu le son. Appuyez sur Reprendre pour continuer.';
      if (error?.code === 'VOICE_START_TIMEOUT') return 'Le micro ne démarre pas. Vérifiez sa connexion et son autorisation, puis appuyez sur Reprendre.';
      if (transient(error)) return 'Connexion vocale interrompue. La demande en cours n’est pas renvoyée automatiquement. Appuyez sur Reprendre.';
      return 'La voix s’est arrêtée. Appuyez sur Reprendre. Détail : ' + (error?.message || 'erreur inconnue');
    }
  }
  const api = { VoiceRecovery, RETRY_DELAY_MS, MAX_RECOGNITION_RECOVERIES, transient };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AgentXVoiceRecovery = api;
})(typeof window === 'undefined' ? globalThis : window);
