'use strict';
(function exposeConversationImages(root) {
  const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  const MAX_PREVIEW_BASE64 = 4 * Math.ceil(64 * 1024 / 3);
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
    decorate: 'Add a sticker',
    collage: 'Open with logos',
    original: 'Download original',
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
    decorate: 'Ajouter un autocollant',
    collage: 'Ouvrir avec les logos',
    original: 'Télécharger l’original',
    gone: 'Cette demande est introuvable dans la conversation.',
    retry: 'Connexion interrompue. Vérification du dessin…',
  };
  function node(tag, text) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; return el; }
  function valid(operation, space) {
    const match = ROUTE.exec(operation?.statusUrl || '');
    return Boolean(match && match[1] === (space === 'family' ? 'family' : 'private') && match[2] === operation.id);
  }
  function createDrawingFrame(holder, statusUrl, EventStream) {
    const frame = node('div'); frame.className = 'conversation-drawing-frame'; frame.hidden = true;
    const canvas = node('canvas'); canvas.hidden = true; frame.setAttribute('aria-hidden', 'true');
    frame.append(canvas); holder.append(frame);
    let stream, subscribed = false, paintedStep = 0;
    function stop() { stream?.close(); stream = null; }
    function hide() { stop(); frame.hidden = true; canvas.hidden = true; canvas.width = 0; }
    function size(dimensions) {
      const { width, height } = dimensions || {};
      if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) {
        holder.style.setProperty('--drawing-ratio', width / height);
      }
    }
    function show(dimensions) {
      size(dimensions);
      frame.hidden = false;
      if (!EventStream || subscribed) return;
      subscribed = true;
      try { stream = new EventStream(statusUrl + '/previews'); } catch { return; }
      stream.addEventListener('finished', stop);
      stream.addEventListener('preview', event => {
        if (!stream || frame.hidden) return;
        let preview;
        try { preview = JSON.parse(event.data); } catch { return; }
        const { step, jpeg } = preview || {};
        if (!Number.isInteger(step) || step <= paintedStep || step > 50
          || typeof jpeg !== 'string' || jpeg.length > MAX_PREVIEW_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(jpeg)) return;
        const image = node('img'); image.decoding = 'async';
        image.addEventListener('load', () => {
          if (frame.hidden || !holder.isConnected || step <= paintedStep) return;
          const painter = canvas.getContext('2d');
          if (!painter) return;
          canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
          painter.drawImage(image, 0, 0);
          paintedStep = step; canvas.hidden = false;
        }, { once: true });
        image.src = 'data:image/jpeg;base64,' + jpeg;
      });
    }
    return { show, stop, hide, size };
  }
  function create(block, { space = 'personal', language = 'en', fetcher = root.fetch?.bind(root), delay = 1500,
    displayRetryMs = DISPLAY_RETRY_MS, EventStream = typeof window !== 'undefined' && window.EventSource } = {}) {
    const labels = language === 'fr' ? FR : EN;
    const holder = node('div'); holder.className = 'conversation-image';
    const status = node('p'); status.className = 'display-block-note'; status.setAttribute?.('role', 'status');
    holder.append(status);
    let presentationState = 'unavailable';
    holder._presentationState = () => presentationState;
    const operation = block.operation;
    let timer, displayTimer, controller, disposed = false;
    let drawing, phase, observer;
    function updatePhase(next) {
      if (phase === next) return;
      phase = next;
      observer?.(phase);
    }
    holder._dispose = () => { disposed = true; updatePhase(null); clearTimeout(timer); clearTimeout(displayTimer); controller?.abort(); drawing?.hide(); releaseDrawing(); };
    if (!valid(operation, space)) { status.textContent = block.body || labels.unavailable; return holder; }
    const statusUrl = operation.statusUrl, id = operation.id;
    // The workshop is the adult Atelier: a family drawing stays in its conversation.
    const family = space === 'family';
    if (family && block.presentation !== 'illustration') {
      holder._followDrawing = (base, onChange) => {
        if (statusUrl !== base + '/images/' + id || phase === null) return;
        // The reply can arrive before the first poll. Wait for that read
        // instead of showing work from the initial or restored snapshot.
        if (!phase && (!fetcher || !ACTIVE.has(operation.state))) return;
        observer = onChange;
        if (phase) onChange(phase);
        return () => { if (observer === onChange) observer = null; };
      };
    }
    if (!family) {
      const links = node('div'); links.className = 'display-block-actions';
      const atelier = node('a', labels.workshop); atelier.href = `/images?operation=${id}`; atelier.target = '_blank'; atelier.rel = 'noopener noreferrer';
      links.append(atelier); holder.append(links);
    }
    if (!family && block.presentation !== 'illustration') drawing = createDrawingFrame(holder, statusUrl, EventStream);
    function label(state) {
      const known = Object.hasOwn(labels.states, state);
      if (family && (!known || state === 'archive_failed' || state === 'unknown')) return labels.parent;
      return known ? labels.states[state] : labels.states.unknown;
    }
    let figure, artifactKey;
    function releaseDrawing() {
      if (!holder.dataset?.familyDrawing) return;
      delete holder.dataset.familyDrawing;
      root.FamilyComposer?.closeForDrawing?.(statusUrl + '/image');
    }
    function clearFigure() {
      clearTimeout(displayTimer);
      releaseDrawing();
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
        drawing?.hide();
        img.hidden = false; current.hidden = false; current.append(download);
        if (family && block.presentation !== 'illustration' && root.FamilyComposer) {
          holder.dataset.familyDrawing = 'ready';
          const placement = typeof block.openLogos === 'function' ? block.openLogos : null;
          const decorate = node('button', placement ? labels.collage : labels.decorate);
          if (placement) download.textContent = labels.original;
          decorate.type = 'button'; decorate.className = 'family-compose-open';
          decorate.addEventListener('click', () => {
            if (disposed || figure !== current) return;
            if (placement) placement(url, false);
            else root.FamilyComposer.open({ language, imageUrl: url, use: 'sticker' });
          });
          current.append(decorate);
          if (placement && holder.isConnected) placement(url, true);
        }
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
          drawing?.hide();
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
        drawing?.stop();
        drawing?.size(op.artifact);
        artifactKey = key;
        presentationState = 'loading';
        status.textContent = labels.pendingProof;
        const current = figure = node('figure');
        current.className = drawing ? 'display-block-figure conversation-drawing-result' : 'display-block-figure';
        current.hidden = true;
        holder.append(current); loadArtifact(current, op.artifact.url);
        return false;
      }
      clearFigure();
      const active = ACTIVE.has(op.state);
      if (active) drawing?.show(op.dimensions);
      else drawing?.hide();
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
        if (disposed) return;
        const active = show(data.operation);
        updatePhase(active ? data.operation.state : null);
        if (active) timer = setTimeout(poll, delay);
      } catch (error) {
        if (disposed) return;
        updatePhase(null);
        if (error.terminal) {
          clearFigure(); drawing?.hide(); presentationState = 'unavailable'; status.textContent = labels.gone;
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
