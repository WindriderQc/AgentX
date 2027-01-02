'use strict';

(function expose(root) {
  function create({ host, board, api, base, getSession, localOnly = false, pollMs = 1200 }) {
    const label = document.createElement('label'), toggle = document.createElement('input');
    toggle.type = 'checkbox'; toggle.setAttribute('aria-label', 'Affichage contextuel');
    label.className = 'presentation-companion-toggle';
    label.append(toggle, document.createTextNode(' Affichage contextuel'));
    const status = document.createElement('small'); status.className = 'presentation-companion-status'; status.setAttribute('role', 'status');
    const controls = document.createElement('div');
    controls.className = 'presentation-companion-controls';
    const reason = document.createElement('a');
    reason.href = '/nerve-center?setting=HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY#sectionConfig';
    reason.textContent = 'Entrée explicite seulement · Pourquoi ?';
    reason.hidden = true;
    controls.append(label, reason);
    host.append(controls);
    const imageSettings = root.NestorContextualImagesSettings?.mount({ host: controls, api });
    controls.append(status);
    let sessionId = null, turnId = null, timer = null, controller = null, epoch = 0, paused = false, fingerprint = null;
    let enabledForTurn = false, expiresAt = 0, imageId = null;
    let delivery = null, deadlineTimer = null;
    const observations = root.NestorPresentationCollaboration?.observer({ board, api, base, getSession, localOnly });
    const clear = () => { clearTimeout(deadlineTimer); clearTimeout(timer); timer = null; controller?.abort(); controller = null; };
    async function stopRemote(id, turn, end = false) {
      if (!id || !turn) return;
      try { await api(`${base}/${encodeURIComponent(id)}/companion/stop`, { method: 'POST', body: JSON.stringify({ turnId: turn, end }) }); } catch { /* next turn also invalidates it */ }
    }
    function pause() { paused = true; if (localOnly) { delivery = null; clear(); } if (enabledForTurn) void stopRemote(sessionId, turnId); }
    const eligible = session => session?.backend === 'hermes' && !session.ephemeral && !session.llmx
      && (!session.agentId || session.agentId === 'main') && (!session.status || session.status === 'active')
      && (!session.packId || session.packId === 'personal_operator') && (!session.scopeId || session.scopeId === 'personal');
    const hint = session => !toggle.checked || toggle.disabled ? '' : session && !eligible(session)
      ? 'Disponible dans un fil personnel conservé avec Hermes principal.'
      : localOnly ? 'Au prochain message vocal, les cartes pourront être regroupées localement. Illustrations désactivées.'
        : 'Au prochain message admissible.';
    toggle.onchange = () => {
      reset(); status.textContent = hint(getSession());
    };
    const manual = () => { pause(); status.textContent = toggle.checked ? 'Vue conservée pour ce message.' : ''; };
    root.addEventListener('nestor-presentation-user-change', manual);
    async function poll(generation) {
      if (generation !== epoch || !enabledForTurn || Date.now() > expiresAt) return;
      if (getSession()?.sessionId !== sessionId) { pause(); return; }
      controller = new AbortController();
      try {
        const data = await api(`${base}/${encodeURIComponent(sessionId)}/companion/${encodeURIComponent(turnId)}`, { signal: controller.signal });
        if (generation !== epoch || data.turnId !== turnId || getSession()?.sessionId !== sessionId) return;
        if (localOnly) {
          if (!delivery) return;
          if (Date.now() > delivery.until) {
            status.textContent = 'Proposition expirée. Cartes de base conservées.';
            return;
          }
          if (paused || data.sessionId !== sessionId || !data.localOnly) {
            delivery = null;
            if (!paused) status.textContent = 'Disposition locale indisponible. Cartes de base conservées.';
            return;
          }
          if (data.layout && delivery && delivery.apply(data.layout)) {
            status.textContent = 'Disposition locale confirmée.';
            delivery = null;
          } else if (data.state !== 'pending') {
            delivery = null;
            status.textContent = 'Cartes de base conservées.';
          }
          return;
        }
        const image = data.illustration, id = image?.operation?.id;
        if (id && id !== imageId && root.IllustratedFrame?.show(image)) imageId = id;
        if (!paused && data.state === 'ready' && data.suggestion?.fingerprint !== fingerprint) {
          // Backend validation is authoritative; also constrain browser fixtures
          // and stale clients to the same inert display-only surface.
          const block = data.suggestion?.block;
          if (block?.from === 'companion' && ['page', 'text', 'list', 'table', 'review'].includes(block.kind)
              && board.addCompanion?.(block)) {
            fingerprint = data.suggestion.fingerprint; status.textContent = data.suggestion.focus?.status === 'unavailable'
              ? 'Vue générale affichée ; focus proposé indisponible.' : 'Affichage adapté au contexte.';
          }
        } else if (data.state === 'unavailable') status.textContent = 'Suivi visuel indisponible ; la conversation continue.';
        else if (data.state === 'limited') status.textContent = 'Suivi visuel en pause pour ce message.';
        else if (!paused && !fingerprint && ['pending', 'running'].includes(data.state)) status.textContent = 'Analyse du contexte visuel…';
        else if (!paused && !fingerprint && data.state === 'idle') status.textContent = 'Aucune nouvelle vue à afficher.';
        const research = data.collaboration?.research;
        status.dataset.research = research?.status || 'unavailable';
        status.dataset.sources = String(research?.sources?.length || 0);
      } catch (error) {
        if (generation === epoch && (!localOnly || delivery) && error.name !== 'AbortError') status.textContent = 'Suivi visuel indisponible ; la conversation continue.';
      } finally {
        if (generation === epoch && (!localOnly || delivery && Date.now() < delivery.until && !paused)) timer = setTimeout(() => { void poll(generation); }, pollMs);
      }
    }
    const observer = new MutationObserver(() => {
      if (host.isConnected) return;
      observer.disconnect(); reset(); imageSettings?.destroy(); root.removeEventListener('nestor-presentation-user-change', manual);
    });
    observer.observe(host.closest('#app') || document.body, { childList: true, subtree: true });
    function reset() {
      if (enabledForTurn) void stopRemote(sessionId, turnId, true);
      delivery = null; imageId = null;
      epoch++; clear(); observations?.stop(); paused = true; enabledForTurn = false; sessionId = turnId = null; status.textContent = '';
    }
    return {
      enabled: session => !toggle.disabled && toggle.checked && eligible(session),
      begin(session, id, channel = 'voice') {
        delivery = null;
        const previous = sessionId, previousTurn = turnId; clear(); observations?.stop(); epoch++; paused = board.canFollow?.() === false; fingerprint = null;
        sessionId = session.sessionId; turnId = id;
        enabledForTurn = this.enabled(session) && (!localOnly || channel === 'voice'); expiresAt = Date.now() + 300000;
        if (previous && previous !== sessionId) void stopRemote(previous, previousTurn);
        status.textContent = !enabledForTurn ? hint(session) : paused ? 'Vue épinglée. Disposition conservée.'
          : localOnly ? 'Disposition locale seulement. Aucun partage d’écran avec Hermes.' : '';
        return enabledForTurn;
      },
      follow() { if (enabledForTurn) { observations?.begin(sessionId, turnId); if (!localOnly) void poll(epoch); } },
      complete(view, turn) {
        const local = localOnly && enabledForTurn && !paused && turn?.display?.length > 1;
        const apply = view?.complete(turn, local);
        if (!local || !apply) return;
        delivery = { apply, until: Date.now() + 3500 };
        const pending = delivery;
        deadlineTimer = setTimeout(() => {
          if (delivery !== pending) return;
          delivery = null; clear();
          status.textContent = 'Proposition expirée. Cartes de base conservées.';
        }, 3500);
        status.textContent = 'Cartes de base affichées. Disposition locale en cours.';
        void poll(epoch);
      },
      pinned: () => paused,
      explicit() { if (!localOnly) pause(); },
      configure(backend, runtime) {
        toggle.disabled = Boolean(runtime?.protectedSourcesLocalOnly || (runtime?.nativeExplicitInputOnly && !localOnly));
        reason.hidden = !toggle.disabled && !localOnly;
        reason.textContent = runtime?.protectedSourcesLocalOnly ? 'Sources locales seulement · Pourquoi ?' : localOnly ? 'Disposition vocale locale · Pourquoi ?' : 'Entrée explicite seulement · Pourquoi ?';
        reason.href = '/nerve-center?setting=' + (runtime?.protectedSourcesLocalOnly
          ? 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY' : 'HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY') + '#sectionConfig';
        const visible = backend === 'hermes';
        controls.hidden = !visible;
        imageSettings?.visible(visible && !localOnly);
        if (!visible || toggle.disabled) reset();
        if (visible && !enabledForTurn) status.textContent = hint(getSession());
      },
      reset,
      destroy() {
        observer.disconnect(); reset(); imageSettings?.destroy();
        root.removeEventListener('nestor-presentation-user-change', manual); controls.remove();
      }
    };
  }
  root.NestorPresentationCompanion = Object.freeze({ create });
}(typeof window === 'undefined' ? globalThis : window));
