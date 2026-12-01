'use strict';
(function exposeConversationImages(root) {
  const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  const ROUTE = new RegExp('^/api/voice-personas/(family|private)/sessions/[a-zA-Z0-9_-]{1,80}/images/(' + UUID + ')$');
  const ACTIVE = new Set(['queued', 'accepted', 'reserving', 'generating', 'archiving', 'restoring']);
  const DISPLAY_RETRY_MS = [1000, 2500, 5000, 10000];
  const EN = {
    states: { queued: 'Your drawing is waiting its turn.', accepted: 'Your drawing has been requested.', reserving: 'Preparing the drawing…', generating: 'Your drawing is taking shape…',
    archiving: 'Saving the drawing…', restoring: 'Final checks…', completed: 'Your image is ready.',
    failed: 'The drawing could not be prepared.', cancelled: 'The drawing was cancelled.',
    archive_failed: 'The drawing is waiting to be recovered in the workshop.', unknown: 'The drawing’s state must be checked in the workshop. No new image is started automatically.' },
    unavailable: 'Image request unavailable.',
    workshop: 'Continue in the workshop',
    parent: 'The drawing needs a parent to check it. No new drawing is started automatically.',
    pendingProof: 'The image’s availability is still to be confirmed.',
    creation: 'Local creation',
    missing: 'This image is no longer available.',
    download: 'Download the image',
    gone: 'This request is no longer available in the conversation.',
    retry: 'Connection interrupted. Checking the drawing…',
  };
  const FR = {
    states: {
      queued: 'Ton dessin attend son tour.',
      accepted: 'Ta demande de dessin est reçue.',
      reserving: 'Préparation du dessin…',
      generating: 'Ton dessin prend forme…',
      archiving: 'Enregistrement du dessin…',
      restoring: 'Dernières vérifications…',
      completed: 'Ton image est prête.',
      failed: 'Le dessin n’a pas pu être préparé.',
      cancelled: 'Le dessin a été annulé.',
      archive_failed: 'Le dessin est à récupérer dans l’atelier.',
      unknown: 'L’état du dessin est à vérifier dans l’atelier.',
    },
    unavailable: 'La demande d’image est indisponible.',
    workshop: 'Continuer dans l’atelier',
    parent: 'Demande à un parent de vérifier ton dessin.',
    pendingProof: 'Je vérifie si l’image est disponible.',
    creation: 'Création locale',
    missing: 'Cette image est indisponible.',
    download: 'Télécharger l’image',
    gone: 'Cette demande est introuvable dans la conversation.',
    retry: 'Connexion interrompue. Vérification du dessin…',
  };
  function node(tag, text) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; return el; }
  function valid(operation, space) {
    const match = ROUTE.exec(operation?.statusUrl || '');
    return Boolean(match && match[1] === (space === 'family' ? 'family' : 'private') && match[2] === operation.id);
  }
  function create(block, { space = 'personal', language = 'en', fetcher = root.fetch?.bind(root), delay = 1500, displayRetryMs = DISPLAY_RETRY_MS } = {}) {
    const labels = language === 'fr' ? FR : EN;
    const holder = node('div'); holder.className = 'conversation-image';
    const status = node('p'); status.className = 'display-block-note'; status.setAttribute?.('role', 'status');
    holder.append(status);
    let presentationState = 'unavailable';
    holder._presentationState = () => presentationState;
    const operation = block.operation;
    let timer, displayTimer, controller, disposed = false;
    holder._dispose = () => { disposed = true; clearTimeout(timer); clearTimeout(displayTimer); controller?.abort(); };
    if (!valid(operation, space)) { status.textContent = block.body || labels.unavailable; return holder; }
    const statusUrl = operation.statusUrl, id = operation.id;
    // The workshop is the adult Atelier: a family drawing stays in its conversation.
    const family = space === 'family';
    if (!family) {
      const links = node('div'); links.className = 'display-block-actions';
      const atelier = node('a', labels.workshop); atelier.href = `/images?operation=${id}`; atelier.target = '_blank'; atelier.rel = 'noopener noreferrer';
      links.append(atelier); holder.append(links);
    }
    function label(state) {
      const known = Object.hasOwn(labels.states, state);
      if (family && (!known || state === 'archive_failed' || state === 'unknown')) return labels.parent;
      return known ? labels.states[state] : labels.states.unknown;
    }
    let figure, artifactKey;
    function clearFigure() {
      clearTimeout(displayTimer);
      figure?.remove();
      figure = null; artifactKey = null;
    }
    function loadArtifact(current, url, attempt = 0) {
      if (disposed || figure !== current) return;
      const img = node('img');
      img.alt = block.title || block.body || labels.creation;
      img.hidden = true; img.decoding = 'async';
      img.addEventListener('load', () => {
        if (disposed || figure !== current) return;
        const download = node('a', labels.download); download.href = url; download.download = 'image-' + id + '.png';
        img.hidden = false; current.hidden = false; current.append(download);
        presentationState = 'visible';
        status.textContent = labels.states.completed;
      }, { once: true });
      img.addEventListener('error', () => {
        if (disposed || figure !== current) return;
        img.remove();
        if (attempt < displayRetryMs.length) {
          // The browser cannot see the status of an image request. A temporary
          // transport failure is not a failed render. Retry this exact scoped
          // artifact only, never the creation or an alternate URL.
          displayTimer = setTimeout(() => loadArtifact(current, url, attempt + 1), displayRetryMs[attempt]);
        } else {
          presentationState = 'unavailable';
          status.textContent = labels.missing;
        }
      }, { once: true });
      img.src = url; current.append(img);
    }
    function show(op) {
      const ready = op.state === 'completed' && op.runtimeRestored === true
        && /^[a-f0-9]{64}$/.test(op.artifact?.sha256 || '') && op.artifact.url === statusUrl + '/image';
      if (ready) {
        const key = op.artifact.sha256;
        // A receipt proves the worker finished, not that the browser loaded the bytes.
        // In particular, a receipt poll must not reset a load or retry already observed.
        if (figure && artifactKey === key) return false;
        clearFigure();
        artifactKey = key;
        presentationState = 'loading';
        status.textContent = labels.pendingProof;
        const current = figure = node('figure'); current.className = 'display-block-figure'; current.hidden = true;
        holder.append(current); loadArtifact(current, op.artifact.url);
        return false;
      }
      clearFigure();
      const active = ACTIVE.has(op.state);
      presentationState = active ? 'loading' : 'unavailable';
      status.textContent = op.state === 'completed' ? labels.pendingProof : label(op.state);
      return active;
    }
    async function poll() {
      if (disposed || holder.isConnected === false) return holder._dispose();
      let timeout;
      try {
        controller = new AbortController(); timeout = setTimeout(() => controller.abort(), 10000);
        const response = await fetcher(statusUrl, { signal: controller.signal, cache: 'no-store', redirect: 'error' });
        const data = await response.json();
        if (!response.ok || !data.ok) throw Object.assign(new Error('Read unavailable'), { terminal: response.status === 404 });
        if (data.operation?.id !== id || data.operation.statusUrl !== statusUrl || !valid(data.operation, space)) throw Object.assign(new Error('Invalid receipt'), { terminal: true });
        if (!disposed && show(data.operation)) timer = setTimeout(poll, delay);
      } catch (error) {
        if (disposed) return;
        if (error.terminal) {
          clearFigure(); presentationState = 'unavailable'; status.textContent = labels.gone;
        } else {
          // A failed status read cannot retract a verified receipt or a displayed image.
          if (!figure && presentationState === 'loading') status.textContent = labels.retry;
          timer = setTimeout(poll, 5000);
        }
      } finally { clearTimeout(timeout); }
    }
    show(operation);
    // Restored cards read the current receipt too. Reads never resubmit a creation.
    if (fetcher) timer = setTimeout(poll, 0);
    return holder;
  }
  function addExplicit(base, block, board, present = value => board.add(value)) {
    const space = /^\/api\/voice-personas\/(family|private)\/sessions\/[a-zA-Z0-9_-]{1,80}$/.exec(base)?.[1];
    const operation = block?.operation;
    if (!space || block?.kind !== 'image' || block.source !== 'local' || block.presentation === 'illustration'
        || !valid(operation, space) || operation.statusUrl !== base + '/images/' + operation.id) return false;
    if (!board.has('image:' + operation.id)) present(block);
    return true;
  }
  async function resume(base, add, { fetcher = root.fetch?.bind(root), current = () => true } = {}) {
    if (!/^\/api\/voice-personas\/(?:family|private)\/sessions\/[a-zA-Z0-9_-]{1,80}$/.test(base)) return;
    try {
      const response = await fetcher(base + '/images', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) });
      const data = await response.json();
      if (!response.ok || !data.ok || !current()) return;
      for (const block of (data.blocks || []).slice(0, 30).reverse()) {
        // Illustrations belong to the live frame; a reopened conversation does not replay them.
        if (block.kind === 'image' && block.source === 'local' && block.presentation !== 'illustration'
          && block.operation?.statusUrl === base + '/images/' + block.operation.id) add(block);
      }
    } catch { /* Existing history remains usable; recovery never creates another image. */ }
  }
  root.ConversationImages = Object.freeze({ create, resume, valid, addExplicit });
}(typeof window !== 'undefined' ? window : globalThis));
