'use strict';

(function expose(root) {
  function create({ host, board, api, base, getSession, pollMs = 1200 }) {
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
    const observations = root.NestorPresentationCollaboration?.observer({ board, api, base, getSession });
    const clear = () => { clearTimeout(timer); timer = null; controller?.abort(); controller = null; };
    async function stopRemote(id, turn, end = false) {
      if (!id || !turn) return;
      try { await api(`${base}/${encodeURIComponent(id)}/companion/stop`, { method: 'POST', body: JSON.stringify({ turnId: turn, end }) }); } catch { /* next turn also invalidates it */ }
    }
    function pause() { paused = true; if (enabledForTurn) void stopRemote(sessionId, turnId); }
    toggle.onchange = () => {
      reset(); status.textContent = toggle.checked ? 'Actif à partir du prochain message.' : '';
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
        if (generation === epoch && error.name !== 'AbortError') status.textContent = 'Suivi visuel indisponible ; la conversation continue.';
      } finally {
        if (generation === epoch) timer = setTimeout(() => { void poll(generation); }, pollMs);
      }
    }
    const observer = new MutationObserver(() => {
      if (host.isConnected) return;
      observer.disconnect(); reset(); imageSettings?.destroy(); root.removeEventListener('nestor-presentation-user-change', manual);
    });
    observer.observe(host.closest('#app') || document.body, { childList: true, subtree: true });
    function reset() {
      if (enabledForTurn) void stopRemote(sessionId, turnId, true);
      imageId = null;
      epoch++; clear(); observations?.stop(); paused = true; enabledForTurn = false; sessionId = turnId = null; status.textContent = '';
    }
    return {
      enabled: session => !toggle.disabled && toggle.checked && session?.backend === 'hermes' && !session.ephemeral,
      begin(session, id) {
        const previous = sessionId, previousTurn = turnId; clear(); observations?.stop(); epoch++; paused = board.canFollow?.() === false; fingerprint = null;
        sessionId = session.sessionId; turnId = id;
        enabledForTurn = this.enabled(session); expiresAt = Date.now() + 300000;
        if (previous && previous !== sessionId) void stopRemote(previous, previousTurn);
        status.textContent = '';
        return enabledForTurn;
      },
      follow() { if (enabledForTurn) { observations?.begin(sessionId, turnId); void poll(epoch); } },
      pinned: () => paused,
      explicit: pause,
      configure(backend, runtime) {
        toggle.disabled = Boolean(runtime?.nativeExplicitInputOnly || runtime?.protectedSourcesLocalOnly);
        reason.hidden = !toggle.disabled;
        reason.textContent = runtime?.protectedSourcesLocalOnly ? 'Sources locales seulement · Pourquoi ?' : 'Entrée explicite seulement · Pourquoi ?';
        reason.href = '/nerve-center?setting=' + (runtime?.protectedSourcesLocalOnly
          ? 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY' : 'HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY') + '#sectionConfig';
        const visible = backend === 'hermes';
        controls.hidden = !visible;
        imageSettings?.visible(visible);
        if (!visible) reset();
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
