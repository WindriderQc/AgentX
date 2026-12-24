/* A single tab-local receipt reference. Core alone owns the request and its result. */
(function (root) {
  'use strict';
  const key = 'household.personal.unconfirmed.v1';
  const windowMs = 24 * 60 * 60 * 1000;
  const validId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(id);
  function mount({ card, transcript, api, sessionBase, resumeSession, canSwitch, currentId, french, storage = () => root.sessionStorage }) {
    let controller, generation = 0;
    function read() {
      try {
        const raw = storage().getItem(key);
        if (!raw) return null;
        const ref = JSON.parse(raw);
        const age = Date.now() - ref.at;
        if (validId(ref.sessionId) && validId(ref.turnId) && Number.isSafeInteger(ref.at) && age >= 0 && age <= windowMs) return ref;
        storage().removeItem(key);
      } catch { /* The usual recent conversations list also works without tab storage. */ }
      return null;
    }
    let ticket = read();
    function owns(ref) {
      const saved = ref && read();
      return !!saved && saved.sessionId === ref.sessionId && saved.turnId === ref.turnId && saved.at === ref.at;
    }
    function suspend() {
      ++generation;
      controller?.abort();
      controller = null;
    }
    function reset() {
      suspend();
      card.hidden = true;
      if (owns(ticket)) {
        try { storage().removeItem(key); } catch {}
      }
      ticket = null;
    }
    function begin(session, turnId) {
      reset();
      if (session.ephemeral || session.scopeId !== 'personal' || !validId(session.sessionId) || !validId(turnId)) return;
      const ref = { sessionId: session.sessionId, turnId, at: Date.now() };
      try { storage().setItem(key, JSON.stringify(ref)); ticket = ref; } catch {}
      return ticket;
    }
    function settle(ref) {
      if (ref && ticket === ref) reset();
    }
    function received(ref, reply) {
      if (!reply.awaitingOriginalReply || reply.cancelled || reply.failed) settle(ref);
    }
    function restore() {
      const ref = ticket;
      if (!owns(ref)) return false;
      suspend();
      const turnMatches = turn => turn?.sessionId === ref.sessionId && turn.clientTurnId === ref.turnId;
      const version = generation, fr = french();
      card.innerHTML = '<p><strong></strong></p><p class="conversation-resume-preview" role="status"></p>'
        + '<div class="conversation-resume-actions"><button type="button" class="button primary" data-recover-turn></button>'
        + '<button type="button" class="button"></button></div>';
      const [check, dismiss] = card.querySelectorAll('button');
      const status = card.querySelector('.conversation-resume-preview');
      card.querySelector('strong').textContent = fr ? 'Réponse à vérifier' : 'Unconfirmed reply';
      status.textContent = fr ? 'Vérifie la réponse sans renvoyer la demande.' : 'Check the saved reply without resending your request.';
      check.textContent = fr ? 'Vérifier la réponse' : 'Check reply';
      dismiss.textContent = fr ? 'Ignorer' : 'Dismiss';
      dismiss.onclick = () => settle(ref);
      card.hidden = false;
      check.onclick = async () => {
        const current = () => version === generation && card.isConnected && !card.hidden && owns(ref);
        if (!current() || check.disabled) return;
        const ready = () => {
          if (canSwitch()) return true;
          status.textContent = fr ? 'Termine la demande ou le brouillon en cours avant de reprendre.' : 'Finish the current request or draft before resuming.';
          return false;
        };
        if (!ready()) return;
        controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const url = sessionBase + '/' + encodeURIComponent(ref.sessionId) + '/history';
        check.disabled = true;
        status.textContent = fr ? 'Vérification…' : 'Checking…';
        try {
          const { turn } = await api(url + '?turnId=' + encodeURIComponent(ref.turnId), { signal, cache: 'no-store' });
          if (!current() || signal.aborted || !turnMatches(turn) || !['completed', 'cancelled', 'failed'].includes(turn.outcome)) return;
          const history = await api(url, { signal, cache: 'no-store' });
          if (!current() || signal.aborted || history.session?.sessionId !== ref.sessionId || history.session.scopeId !== 'personal'
            || history.session.ephemeral || !history.turns?.some(row => turnMatches(row) && row.outcome === turn.outcome
              && !!row.interrupted === !!turn.interrupted)) return;
          if (!ready()) return;
          await resumeSession(history.session, check, { resumeVoice: false, history });
        } catch { /* Never retry a submission. A later manual read can reconcile a missing receipt. */ }
        finally {
          if (current()) {
            check.disabled = false;
            if (ready()) status.textContent = fr ? 'Résultat non confirmé. Tu peux vérifier à nouveau.' : 'Result unconfirmed. You can check again.';
          }
        }
      };
      return true;
    }

    // Keep the cross-device suggestion when this tab has no outstanding turn (#120).
    async function offer() {
      if (restore()) return;
      const version = generation;
      try {
        const { sessions = [] } = await api(sessionBase + '/recent?limit=1&preview=true');
        const [latest] = sessions, at = Date.parse(latest?.lastTurnAt || '');
        if (version !== generation || !latest || !Number.isFinite(at) || Date.now() - at > windowMs
          || currentId() === latest.sessionId || transcript.querySelector('.conversation-message')) return;
        const minutes = Math.max(1, Math.round((Date.now() - at) / 60000));
        card.innerHTML = '<p><strong>Resume the last conversation</strong> <span class="muted"></span></p>'
          + '<p class="conversation-resume-preview"></p><div class="conversation-resume-actions">'
          + '<button type="button" class="button primary">Resume</button><button type="button" class="button">Dismiss</button></div>';
        card.querySelector('.muted').textContent = '· ' + (minutes < 60 ? minutes + ' min ago' : Math.round(minutes / 60) + ' h ago');
        card.querySelector('.conversation-resume-preview').textContent = latest.lastTurn?.inputPreview || latest.lastTurn?.replyPreview || '';
        const [resume, dismiss] = card.querySelectorAll('button');
        if (latest.readOnly) {
          card.querySelector('strong').textContent = 'OpenCode · Lecture seule';
          resume.textContent = 'Consulter';
        }
        resume.onclick = () => resumeSession(latest, resume);
        dismiss.onclick = reset;
        card.hidden = false;
      } catch { /* Keep the conversation usable when recent history is offline. */ }
    }
    return { begin, settle, received, reset, suspend, restore, offer, pending: () => owns(ticket) };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { mount };
  else root.NestorReturn = { mount };
}(typeof window !== 'undefined' ? window : globalThis));
