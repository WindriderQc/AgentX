'use strict';

(function expose(root) {
  const written = typeof module !== 'undefined' && module.exports
    ? require('../../../public/js/conversation-written') : root.ConversationWritten;
  const COPY = {
    fr: { listen: 'Réécouter cette réponse', stop: 'Arrêter la relecture', playing: 'Lecture en cours…',
      complete: 'Relecture terminée.', stopped: 'Relecture arrêtée.', busy: 'Mettez la voix en pause pour réécouter cette réponse.',
      failed: 'La relecture a échoué. La réponse reste disponible.' },
    en: { listen: 'Listen to this answer again', stop: 'Stop replay', playing: 'Playing…',
      complete: 'Replay finished.', stopped: 'Replay stopped.', busy: 'Pause voice to listen to this answer again.',
      failed: 'Replay failed. The answer is still available.' }
  };

  function interruptedPlayback(timings) {
    return ['user_paused', 'interrupted'].includes(timings?.playbackOutcome);
  }

  const cancelledText = language => language === 'en' ? 'Request cancelled.' : 'Demande annulée.';

  function savedAnswer(turn, session) {
    if (!session?.sessionId || session.ephemeral || turn?.sessionId !== session.sessionId || !turn.clientTurnId
      || turn.channel !== 'voice' || turn.outcome !== 'completed' || turn.interrupted || turn.textRetention !== 'full'
      || !interruptedPlayback(turn.voiceTimings) || !turn.replyText?.trim()) return null;
    return { text: turn.replyText, language: turn.speechLanguage || session.voice?.language,
      speakerAgentId: turn.speakerAgentId, sessionId: session.sessionId };
  }

  function create({ host, base, api, getSession, getLanguage, mayPlay, beforePlay, synthesize,
    speech = root.NestorSpeech, makePlayer = () => new root.VoixAudio.Speech({ retryUnplayed: true }) }) {
    let active, player, reading;
    const copy = () => COPY[getLanguage() === 'en' ? 'en' : 'fr'];
    function stop() {
      reading?.abort();
      reading = null;
      if (!active) return;
      const { button, status } = active;
      active = null;
      player?.cancel();
      button.textContent = copy().listen;
      status.textContent = copy().stopped;
    }

    function bind(row, turn) {
      const answer = savedAnswer(turn, getSession());
      if (!answer || row.querySelector('.conversation-reply-replay')) return;
      const doc = row.ownerDocument, controls = doc.createElement('div');
      controls.className = 'conversation-work-actions conversation-reply-replay';
      const button = doc.createElement('button'), status = doc.createElement('small');
      button.type = 'button';
      button.className = 'button';
      button.textContent = copy().listen;
      status.setAttribute('role', 'status');
      button.onclick = async () => {
        if (active?.button === button) { stop(); return; }
        if (getSession()?.sessionId !== answer.sessionId || !mayPlay()) { status.textContent = copy().busy; return; }
        const segments = speech.splitSpeechText(speech.speechText(answer.text, { readAloud: true }));
        beforePlay();
        stop();
        const request = { button, status };
        active = request;
        button.textContent = copy().stop;
        status.textContent = copy().playing;
        try {
          if (!segments.length) throw Error('No readable answer');
          player ||= makePlayer();
          await player.speak((signal, text, after) => synthesize({ ...answer, text }, signal, after), { segments });
          if (active === request) status.textContent = copy().complete;
        } catch {
          if (active === request) status.textContent = copy().failed;
        } finally {
          if (active === request) { active = null; button.textContent = copy().listen; }
        }
      };
      controls.append(button, status);
      row.append(controls);
    }

    async function refresh(session, turnId, timings) {
      if (session.ephemeral || !interruptedPlayback(timings) || getSession()?.sessionId !== session.sessionId) return;
      const row = [...host.querySelectorAll('.conversation-message.assistant[data-turn]')].find(node => node.dataset.turn === turnId);
      if (!row || row.querySelector('.conversation-reply-replay')) return;
      reading?.abort();
      const request = new AbortController();
      reading = request;
      try {
        const { turn } = await api(`${base}/${encodeURIComponent(session.sessionId)}/history?turnId=${encodeURIComponent(turnId)}`,
          { signal: AbortSignal.any([request.signal, AbortSignal.timeout(5500)]) });
        if (reading === request && host.contains(row) && turn?.clientTurnId === turnId) bind(row, turn);
      } catch { /* The answer can still be restored from its retained conversation. */ }
      finally { if (reading === request) reading = null; }
    }
    return { bind, refresh, stop };
  }

  // Older 202 receipts include the speech projection and original trace only.
  // Fill in the written source from that conversation, never a neighbouring turn.
  async function savedReply({ saved, session, turnId, signal, api, sessionBase, current, showPageBlocks, showWritten }) {
    if (!current() || !saved?.reply || saved.interrupted || saved.outcome && saved.outcome !== 'completed'
      || saved.turnId && saved.turnId !== turnId || saved.sessionId && saved.sessionId !== session.sessionId) return null;
    let source = saved;
    if (!session.ephemeral && !written.valid(saved.written)) {
      const history = await api(`${sessionBase}/${encodeURIComponent(session.sessionId)}/history`, { signal }).catch(() => null);
      source = history?.turns?.find(turn => turn.sessionId === session.sessionId && (saved.traceId
        ? turn.traceId === saved.traceId : turn.clientTurnId === turnId));
    }
    if (!current() || source?.interrupted || source?.outcome && source.outcome !== 'completed') return null;
    showPageBlocks(source?.display || saved.display);
    if (written.valid(source?.written)) showWritten(source);
    return saved.reply;
  }

  function waitForHistory(signal) {
    return new Promise(resolve => {
      const timer = setTimeout(finish, 1600);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  // After a broken stream, only read the retained turn. Never submit its
  // text again, even when the native history has not reached this page yet.
  async function recover({ session, turnId, family, current, signal, api, sessionBase, status, turnLanguage,
    showPageBlocks, showWritten, showTools, showExecution, workflow, activity, reportedError = false, streamedText, onDelta }) {
    if (family || session.ephemeral || !session.sessionId || !turnId || !current()) return null;
    const url = `${sessionBase}/${encodeURIComponent(session.sessionId)}/history?turnId=${encodeURIComponent(turnId)}`;
    // Only these backends can reconcile a native run in the history route.
    const native = ['opencode', 'hermes'].includes(session.backend);
    const recoverySignal = AbortSignal.any([signal, AbortSignal.timeout(native ? 65000 : 12000)]);
    const english = turnLanguage === 'en';
    status.textContent = english ? 'Reconnecting to the saved reply…' : 'Reprise de la réponse…';
    let pending = false;
    while (current() && !recoverySignal.aborted) {
      let data;
      try { data = await api(url, { signal: AbortSignal.any([recoverySignal, AbortSignal.timeout(5500)]) }); }
      catch (error) { if (error.status >= 400 && error.status < 500 && error.status !== 429) break; }
      if (!current() || recoverySignal.aborted) break;
      const turn = data?.turn;
      pending ||= data?.pending === true;
      if (turn) {
        if (turn.clientTurnId !== turnId || turn.sessionId !== session.sessionId) break;
        if (turn.outcome === 'cancelled') {
          workflow?.stream(turnId, { type: 'interrupted' });
          activity('execution-interrupted');
          return { text: cancelledText(turnLanguage), language: turnLanguage, cancelled: true, awaitingOriginalReply: true };
        }
        if (turn.outcome === 'failed') {
          showWritten(turn);
          workflow?.stream(turnId, { type: 'error' });
          activity('execution-interrupted');
          return { text: english ? 'Response failed. Check this turn in the history.' : 'Échec de la réponse. Consulte ce tour dans l’historique.',
            language: turnLanguage, failed: true, awaitingOriginalReply: true };
        }
        if (turn.outcome !== 'completed' || turn.interrupted || turn.textRetention && turn.textRetention !== 'full' || !turn.replyText?.trim()) break;
        showPageBlocks(turn.display);
        if (written.valid(turn.written)) showWritten(turn);
        showTools(turn.toolEvidence);
        showExecution(turn);
        workflow?.stream(turnId, { type: 'done', data: turn });
        activity('done', { sessionId: session.sessionId, traceId: turn.traceId });
        const language = turn.speechLanguage || turnLanguage;
        // A live speech stream already owns every received word, including any
        // unfinished clause. Only append the missing suffix of an exact match.
        if (streamedText && turn.replyText.startsWith(streamedText) && turn.replyText.length > streamedText.length && current())
          onDelta?.(turn.replyText.slice(streamedText.length), language);
        return { text: turn.replyText, language };
      }
      if (data?.pending === false || reportedError && !native) break;
      await waitForHistory(recoverySignal);
    }
    if (!current() || reportedError && !pending) return null;
    activity('execution-interrupted');
    workflow?.stream(turnId, { type: 'deferred' });
    const text = session.backend === 'opencode'
      ? english ? 'Result unconfirmed. Check this turn in OpenCode before continuing.' : 'Résultat incertain. Vérifie ce tour dans OpenCode avant de continuer.'
      : english ? 'Result unconfirmed. Check the conversation history before sending again.' : 'Résultat incertain. Vérifie l’historique de la conversation avant tout nouvel envoi.';
    return { text, language: turnLanguage, awaitingOriginalReply: true };
  }

  const api = Object.freeze({ create, savedAnswer, recover, savedReply, cancelledText });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NestorReplyReplay = api;
}(typeof window !== 'undefined' ? window : globalThis));
