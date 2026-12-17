'use strict';

// Family compositions live only in this dialog. The session drawing remains
// the source for future conversation edits, even after a PNG download.
(function exposeFamilyComposer(root) {
  const API = '/api/voice-personas/family/visuals';
  const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  const ID = new RegExp('^' + UUID + '$');
  const DRAWING = new RegExp('^/api/voice-personas/family/sessions/[a-zA-Z0-9_-]{1,80}/images/' + UUID + '/image$');
  const LIMIT = 8;
  const words = {
    fr: {
      title: 'Mon collage', close: 'Fermer', sticker: 'Autocollants', background: 'Fonds', undo: 'Annuler',
      download: 'Télécharger le PNG', search: 'Nom ou surnom', retry: 'Réessayer', remove: 'Enlever',
      wait: 'Je vérifie les images…', size: 'Taille', layers: 'Autocollant à déplacer',
      first: 'Choisis un fond pour commencer.', next: 'Choisis un autocollant à ajouter.',
      move: 'Fais glisser l’autocollant ou utilise les flèches. Touche le dessin pour le placer.',
      placed: 'Logos placés. Tu peux les déplacer et changer leur taille.',
      checkBoards: 'Je ne repère pas les bandes. Vérifie la position des logos.',
      checkIce: 'Je ne repère pas assez de place libre sur la glace. Vérifie la position des logos.',
      notPlaced: 'Un logo a changé ou a été retiré. Aucun logo ajouté.',
      session: 'Mon dessin', noMatch: 'Aucun résultat. Essaie un autre nom.',
      none: 'Aucune image partagée ici pour le moment.', all: 'Tout voir', pick: 'Lequel veux-tu utiliser ?',
      limit: 'Ton dessin a huit autocollants. Enlève-en un pour faire de la place.',
      large: 'Ces images sont trop grandes ensemble. Essaie une autre image.',
      unavailable: 'Une image a changé ou a été retirée. Choisis-en une autre.',
      offline: 'Je ne peux pas vérifier les images. Les retouches attendent la reconnexion.',
      failure: 'Je ne peux pas ouvrir ces images pour le moment.', saveError: 'Le téléchargement a échoué.',
      saved: 'Ton image est prête. Ton dessin d’origine reste intact.', discard: 'Fermer et perdre les retouches non téléchargées ?',
      hint: 'Les retouches restent ici jusqu’à la fermeture.', canvas: 'Aperçu du collage'
    },
    en: {
      title: 'My collage', close: 'Close', sticker: 'Stickers', background: 'Backgrounds', undo: 'Undo',
      download: 'Download PNG', search: 'Name or nickname', retry: 'Retry', remove: 'Remove',
      wait: 'Checking pictures…', size: 'Size', layers: 'Sticker to move',
      first: 'Choose a background to start.', next: 'Pick a sticker to add.',
      move: 'Drag the sticker or use the arrow keys. Tap the picture to place it.',
      placed: 'Logos placed. You can move and resize them.',
      checkBoards: 'I can’t find the boards. Check the logo positions.',
      checkIce: 'I can’t find enough clear ice. Check the logo positions.',
      notPlaced: 'A logo changed or was removed. No logos added.',
      session: 'My drawing', noMatch: 'No matches. Try another name.',
      none: 'No pictures shared here yet.', all: 'See all', pick: 'Which one would you like to use?',
      limit: 'Your drawing has eight stickers. Remove one to make room.',
      large: 'These pictures are too large together. Try another picture.',
      unavailable: 'A picture has changed or been removed. Choose another one.',
      offline: 'I can’t check pictures right now. Editing will resume when you reconnect.',
      failure: 'I can’t open those pictures right now.', saveError: 'The download failed.',
      saved: 'Your image is ready. Your original drawing is unchanged.', discard: 'Close and lose changes you haven’t downloaded?',
      hint: 'Your changes stay here until you close this window.', canvas: 'Collage preview'
    }
  };

  const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const key = item => item.id + '/' + item.version;
  const drawing = 'drawing';
  const pathFor = (item, use, part) => API + '/' + key(item) + '/' + use + '/' + part;
  const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 64;
  const edge = value => Number.isInteger(value) && value > 0 && value <= 8192;
  function parseList(response, use) {
    const list = new Map();
    if (!response.ok || !Array.isArray(response.items)) throw new Error();
    for (const item of response.items) {
      if (!item || typeof item.id !== 'string' || !ID.test(item.id) || !Number.isSafeInteger(item.version) || item.version < 1 ||
          !Array.isArray(item.uses) || !item.uses.includes(use) || !label(item.name) ||
          !Array.isArray(item.aliases) || item.aliases.length > 8 || !item.aliases.every(label) ||
          !edge(item.width) || !edge(item.height) || item.width * item.height > 16e6) throw new Error();
      list.set(key(item), item);
    }
    return list;
  }

  function bounds(layer, background, icon) {
    const scale = Math.min(background.width / icon.width, background.height / icon.height) * layer.size / 100;
    const w = Math.max(1, Math.round(icon.width * scale));
    const h = Math.max(1, Math.round(Math.round(icon.height * scale) * (layer.ice?.compression ?? 1)));
    // Avoid a one-pixel jump when converting a half-pixel centre to a ratio and back.
    const start = (position, span, size) => Math.max(0, Math.min(span - size, Math.round(position * span - size / 2 + 1e-8)));
    return { x: start(layer.x, background.width, w), y: start(layer.y, background.height, h), w, h };
  }

  // Project the full, transparent image onto a trapezoid. Its width grows
  // linearly towards the near edge. Invert that perspective for source Y
  // so distant details are shorter, too. Integer destination rows cover
  // every pixel exactly once, including on translucent edges.
  function drawOnIce(ctx, image, { x, y, w, h }, { taper, skew }) {
    const source = t => t / (1 - taper * (1 - t));
    let start = 0;
    for (let row = 0; row < h; row++) {
      const end = source((row + 1) / h);
      const far = 1 - (row + .5) / h;
      ctx.drawImage(image, 0, start * image.height, image.width, (end - start) * image.height,
        x + w * (taper / 2 + skew) * far, y + row, w * (1 - taper * far), 1);
      start = end;
    }
  }

  function reconcile(project, catalog) {
    const base = project.base === drawing || catalog.background.has(project.base) ? project.base : null;
    const layers = project.layers.filter(layer => catalog.sticker.has(layer.ref));
    return base === project.base && layers.length === project.layers.length ? project : { base, layers };
  }
  function buildDialog(t, language) {
    const dialog = document.createElement('dialog');
    dialog.id = 'family-composer'; dialog.lang = language;
    dialog.setAttribute('aria-labelledby', 'fc-title');
    const elements = {};
    function add(parent, tag, id, text) {
      const el = document.createElement(tag);
      if (id) { el.id = 'fc-' + id; elements[id] = el; }
      if (text) el.textContent = text;
      if (tag === 'button') el.type = 'button';
      parent.append(el);
      return el;
    }
    const head = add(dialog, 'header');
    add(head, 'h2', 'title', t.title);
    const close = add(head, 'button', 'close', '×');
    close.setAttribute('aria-label', t.close);
    const body = add(dialog, 'div', 'body');
    const workspace = add(body, 'div', 'workspace');
    const stage = add(workspace, 'div', 'stage');
    add(stage, 'p', 'start', t.first);
    const canvas = add(stage, 'canvas', 'canvas');
    canvas.hidden = true;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', t.canvas);
    canvas.setAttribute('aria-describedby', 'fc-tip');
    const tools = add(workspace, 'div', 'tools');
    tools.hidden = true;
    add(tools, 'select', 'layers').setAttribute('aria-label', t.layers);
    add(tools, 'button', 'remove', t.remove);
    const sizeLabel = add(tools, 'label', 'scale', t.size);
    const size = add(sizeLabel, 'input', 'size');
    Object.assign(size, { type: 'range', min: '5', max: '100', step: '1' });
    add(sizeLabel, 'output', 'percent');
    add(workspace, 'p', 'tip');
    const shelf = add(body, 'div', 'shelf');
    const tabs = add(shelf, 'div', 'tabs');
    add(tabs, 'button', 'sticker', t.sticker);
    add(tabs, 'button', 'background', t.background);
    const search = add(shelf, 'input', 'search');
    search.type = 'search'; search.placeholder = t.search; search.maxLength = 100;
    search.setAttribute('aria-label', t.search);
    add(shelf, 'button', 'all', t.all).hidden = true;
    add(shelf, 'div', 'items');
    add(shelf, 'p', 'empty');
    const bottom = add(dialog, 'footer');
    add(bottom, 'p', 'status', t.wait).setAttribute('role', 'status');
    add(bottom, 'button', 'retry', t.retry).hidden = true;
    add(bottom, 'button', 'undo', t.undo);
    add(bottom, 'button', 'save', t.download);
    return { dialog, ...elements };
  }

  // Only accept versioned Family identities. Coordinates come from the actual
  // drawing in this browser, never from the request or the drawing model.
  function copyPlan(plan) {
    if (!['rink', 'frame'].includes(plan?.layout) || !Array.isArray(plan.items) ||
        !plan.items.length || plan.items.length > LIMIT) return null;
    const items = [];
    for (const item of plan.items) {
      if (typeof item?.id !== 'string' || !ID.test(item.id) || !Number.isSafeInteger(item.version) ||
          item.version < 1 || !['team', 'board', 'badge'].includes(item.role)) return null;
      items.push({ id: item.id, version: item.version, role: item.role });
    }
    return { layout: plan.layout, items };
  }

  let active;
  function open({ language = 'fr', imageUrl, use = 'sticker', choices, plan } = {}) {
    let pending = copyPlan(plan);
    if ((imageUrl != null && (typeof imageUrl !== 'string' || !DRAWING.test(imageUrl))) ||
        (plan !== undefined && (!pending || !imageUrl || use !== 'sticker' || choices !== undefined)) ||
        !['sticker', 'background'].includes(use) || (choices !== undefined && !Array.isArray(choices))) return null;
    if (active && !active.dismiss()) return null;
    const t = language === 'en' ? words.en : words.fr;
    const ui = buildDialog(t, language === 'en' ? 'en' : 'fr');
    const { dialog, canvas } = ui;
    ui.start.hidden = true;
    const listeners = new AbortController();
    const on = (target, name, handler) => target.addEventListener(name, handler, { signal: listeners.signal });
    let filter = choices && new Set(choices.filter(item => ID.test(item?.id) && Number.isSafeInteger(item.version)).map(key));
    const uniqueChoice = choices?.length === 1;
    let mode = imageUrl ? use : 'background', busy = false, disposed = false, dirty = false, current, interval;
    let project = { base: imageUrl ? drawing : null, layers: [] };
    const history = [], images = new Map();
    let catalog, drawingHash, selected = -1, drag, resizing, message = '';
    const interactive = () => catalog && !busy && !disposed;
    const selectedLayer = () => project.layers[selected];
    const feedback = text => {
      message = text;
      ui.status.textContent = text;
      ui.status.dataset.tone = [t.checkBoards, t.checkIce, t.notPlaced].includes(text) ? 'warning' : text === t.placed ? 'success' : '';
    };
    const discardImages = keep => {
      for (const [id, bitmap] of images) if (!keep.has(id)) {
        bitmap.close?.();
        images.delete(id);
      }
    };
    function reset() {
      current?.abort();
      catalog = drag = resizing = null;
      busy = false;
      canvas.width = 0;
      canvas.hidden = ui.tools.hidden = true;
      ui.start.hidden = true;
      ui.tip.textContent = '';
      ui.layers.replaceChildren();
      ui.items.replaceChildren();
      ui.empty.hidden = true;
      discardImages(new Set());
      controls();
    }
    function close() {
      if (disposed) return;
      disposed = true;
      clearInterval(interval);
      listeners.abort();
      reset();
      history.length = 0;
      if (dialog.open) dialog.close();
      dialog.remove();
      active = null;
    }
    function dismiss() {
      if (dirty && !root.confirm(t.discard)) return false;
      close();
      return true;
    }
    function controls() {
      const locked = !interactive();
      ui.save.disabled = locked || !project.base;
      ui.undo.disabled = locked || !history.length;
      ui.sticker.disabled = locked || !project.base;
      ui.background.disabled = ui.search.disabled = ui.all.disabled = locked;
      ui.items.inert = ui.tools.inert = locked;
      ui.retry.hidden = !!catalog || busy;
      ui.sticker.setAttribute('aria-pressed', String(mode === 'sticker'));
      ui.background.setAttribute('aria-pressed', String(mode === 'background'));
    }
    function draw(target, preview) {
      const base = images.get(project.base);
      if (!base) return;
      if (target.width !== base.width || target.height !== base.height) {
        target.width = base.width; target.height = base.height;
      }
      const ctx = target.getContext('2d');
      ctx.clearRect(0, 0, base.width, base.height);
      ctx.drawImage(base, 0, 0);
      // A sponsor mark can shrink from thousands of pixels to a narrow panel.
      ctx.imageSmoothingQuality = 'high';
      let box;
      for (const layer of project.layers) {
        const image = images.get(layer.ref);
        const rect = bounds(layer, base, image);
        if (layer.ice) drawOnIce(ctx, image, rect, layer.ice);
        else ctx.drawImage(image, rect.x, rect.y, rect.w, rect.h);
        if (preview && selectedLayer() === layer) box = rect;
      }
      if (box) {
        const unit = base.width / Math.max(canvas.clientWidth, 1);
        ctx.save();
        ctx.lineWidth = unit * 3; ctx.strokeStyle = '#142820';
        ctx.strokeRect(box.x, box.y, box.w, box.h);
        ctx.setLineDash([unit * 5, unit * 3]);
        ctx.lineWidth = unit * 2; ctx.strokeStyle = '#83f3df';
        ctx.strokeRect(box.x, box.y, box.w, box.h);
        ctx.restore();
      }
    }
    function paint() {
      canvas.hidden = !project.base;
      ui.start.hidden = !!project.base;
      ui.tools.hidden = !project.base || !selectedLayer();
      ui.tip.textContent = project.base ? (selectedLayer() ? t.move : t.next) : '';
      ui.layers.replaceChildren();
      if (!ui.tools.hidden) {
        ui.layers.append(...project.layers.map((layer, i) => {
          const option = document.createElement('option');
          option.textContent = (i + 1) + ' · ' + catalog.sticker.get(layer.ref).name;
          option.value = String(i);
          return option;
        }));
        ui.layers.value = String(selected);
        ui.size.value = String(selectedLayer().size);
        ui.percent.textContent = ui.size.value + '%';
      }
      if (project.base) draw(canvas, true);
      else canvas.width = 0;
      controls();
    }

    function shelf() {
      const exact = mode === use && filter;
      const query = normalize(ui.search.value);
      const buttons = [];
      if (mode === 'background' && imageUrl && !exact && normalize(t.session).includes(query)) {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = t.session;
        button.setAttribute('aria-pressed', String(project.base === drawing));
        button.onclick = () => place(drawing);
        buttons.push(button);
      }
      for (const [ref, item] of catalog[mode]) {
        if (exact && !exact.has(ref)) continue;
        if (query && ![item.name, ...item.aliases].some(name => normalize(name).includes(query))) continue;
        const button = document.createElement('button');
        button.type = 'button'; button.dataset.id = item.id;
        const thumbnail = document.createElement('img');
        thumbnail.alt = ''; thumbnail.loading = 'lazy'; thumbnail.decoding = 'async';
        thumbnail.src = pathFor(item, mode, 'thumbnail');
        const title = document.createElement('span');
        title.textContent = item.name;
        button.append(thumbnail, title);
        if (mode === 'background') button.setAttribute('aria-pressed', String(project.base === ref));
        const role = mode;
        button.onclick = () => { if (role === mode) place(ref); };
        buttons.push(button);
      }
      ui.all.hidden = !exact;
      ui.items.replaceChildren(...buttons);
      ui.empty.hidden = buttons.length > 0;
      ui.empty.textContent = query ? t.noMatch : exact ? t.unavailable : t.none;
      controls();
    }
    function tab(role) {
      if (!interactive() || (role === 'sticker' && !project.base)) return;
      mode = role;
      ui.search.value = '';
      feedback(t.hint);
      shelf();
    }
    function remember(previous) {
      history.push(previous);
      if (history.length > 24) history.shift();
      dirty = true;
    }
    function change(next) {
      remember(project);
      project = next;
      selected = project.layers.length - 1;
    }
    function insert(ref, role) {
      if (ref !== drawing && !catalog[role].has(ref)) return t.unavailable;
      if (role === 'background') {
        if (project.base !== ref) change({ base: ref, layers: project.layers });
        mode = 'sticker';
      } else {
        const index = project.layers.length;
        if (!project.base) return t.first;
        if (index >= LIMIT) return t.limit;
        const slots = [[.75,.25],[.25,.25],[.75,.75],[.25,.75],[.5,.5],[.5,.25],[.5,.75],[.25,.5]];
        const [x, y] = slots.find(([cx, cy]) => !project.layers.some(layer =>
          Math.abs(layer.x - cx) < .16 && Math.abs(layer.y - cy) < .16)) || slots[index];
        const layer = { ref, x, y, size: 28 };
        change({ base: project.base, layers: [...project.layers, layer] });
      }
      if (role === use) filter = null;
      ui.search.value = '';
      return '';
    }

    async function read(url, signal) {
      const response = await root.fetch(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal });
      if (!response.ok) throw new Error();
      return response;
    }
    async function list(role, signal) {
      const response = await read(API + '?use=' + role, signal);
      return parseList(await response.json(), role);
    }
    async function checkDrawing(signal) {
      if (!imageUrl) return;
      const statusUrl = imageUrl.slice(0, -6);
      const { ok, operation } = await (await read(statusUrl, signal)).json();
      if (!ok || operation?.state !== 'completed' || operation.runtimeRestored !== true ||
          operation.id !== statusUrl.split('/').pop() || !/^[a-f0-9]{64}$/.test(operation.artifact?.sha256 || '') ||
          operation.statusUrl !== statusUrl || operation.artifact?.url !== imageUrl ||
          (drawingHash && operation.artifact.sha256 !== drawingHash)) throw new Error();
      signal.throwIfAborted();
      drawingHash = operation.artifact.sha256;
    }
    async function refresh(signal) {
      const [sticker, background] = await Promise.all([list('sticker', signal), list('background', signal), checkDrawing(signal)]);
      signal.throwIfAborted();
      catalog = { sticker, background };
      const next = reconcile(project, catalog);
      if (next === project) return true;
      history.length = 0;
      project = next;
      selected = project.layers.length - 1;
      if (!project.base) mode = 'background';
      canvas.width = 0;
      return false;
    }
    async function decode(url, signal) {
      const blob = await (await read(url, signal)).blob();
      if (!['image/png', 'image/jpeg'].includes(blob.type)) throw new Error();
      if (root.createImageBitmap) return root.createImageBitmap(blob);
      const image = new Image();
      const objectUrl = URL.createObjectURL(blob);
      try { image.src = objectUrl; await image.decode(); return image; }
      finally { URL.revokeObjectURL(objectUrl); }
    }
    async function loadImages(signal, extraStickers = []) {
      const required = new Map();
      if (project.base) required.set(project.base, 'background');
      for (const layer of project.layers) required.set(layer.ref, 'sticker');
      for (const ref of extraStickers) required.set(ref, 'sticker');
      discardImages(required);
      let pixels = 0;
      for (const [ref, role] of required) {
        const item = ref === drawing ? null : catalog[role].get(ref);
        const url = ref === drawing ? imageUrl : pathFor(item, role, 'image');
        if (item && pixels + item.width * item.height > 24e6) return false;
        if (!images.has(ref)) {
          const image = await decode(url, signal);
          if (signal.aborted) { image.close?.(); signal.throwIfAborted(); }
          images.set(ref, image);
        }
        const image = images.get(ref);
        if (!edge(image.width) || !edge(image.height) || image.width * image.height > 16e6 ||
            item && (image.width !== item.width || image.height !== item.height)) throw new Error();
        pixels += image.width * image.height;
      }
      return true;
    }
    async function arrange(signal) {
      const refs = pending.items.map(key);
      const allowed = () => refs.every(ref => catalog.sticker.has(ref));
      if (!allowed()) return t.notPlaced;
      try {
        if (!await loadImages(signal, refs)) return t.large;
      } catch (error) {
        // A withdrawal can also reject the PNG request itself.
        signal.throwIfAborted();
        await refresh(signal);
        if (!allowed()) return t.notPlaced;
        throw error;
      }
      // Decoding several PNGs can take time. Check the whole set again before
      // painting anything, without replacing a revoked version by a newer one.
      await refresh(signal);
      if (!allowed()) return t.notPlaced;
      const { placements, detected, checkIce } = root.FamilyLogoLayout.arrange({
        plan: pending, background: images.get(drawing), icons: refs.map(ref => images.get(ref))
      });
      if (!Array.isArray(placements) || placements.length !== refs.length) throw new Error();
      const layers = refs.map((ref, i) => {
        const { x, y, size, ice } = placements[i];
        if (![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
            !Number.isInteger(size) || size < 5 || size > 100) throw new Error();
        const layer = { ref, x, y, size };
        if (ice && pending.layout === 'rink' && pending.items[i].role === 'team') {
          const { compression, taper, skew } = ice;
          if (![compression, taper, skew].every(Number.isFinite) || compression < .42 || compression > .8 ||
              taper < .06 || taper > .26 || Math.abs(skew) > taper / 2) throw new Error();
          layer.ice = { compression, taper, skew };
        }
        return layer;
      });
      change({ base: drawing, layers });
      const checkBoards = pending.layout === 'rink' && !detected && pending.items.some(item => item.role === 'board');
      if (checkBoards) return t.checkBoards;
      return pending.layout === 'rink' && checkIce ? t.checkIce : t.placed;
    }
    // Resolve IDs only against the latest authorized catalogue. A failed
    // connection clears every preview and cancels the current download.
    async function run(action, { quiet = false, choose = false } = {}) {
      if (disposed || busy || document.hidden || drag || resizing) return;
      const request = current = new AbortController(), { signal } = request;
      const timeout = setTimeout(() => request.abort(), 20000);
      busy = true;
      controls();
      if (!quiet) feedback(t.wait);
      try {
        const prior = catalog;
        const allowed = await refresh(signal);
        // Preserve keyboard focus and avoid reloading the thumbnails if every
        // immutable version is still available after a periodic access check.
        if (quiet && allowed && prior && ['background', 'sticker'].every(role =>
          catalog[role].size === prior[role].size && [...prior[role].keys()].every(id => catalog[role].has(id)))) return;
        const previous = project;
        const historySize = history.length;
        let note = allowed ? '' : t.unavailable;
        if (allowed && action) note = await action(signal);
        signal.throwIfAborted();
        if (pending) {
          note = await arrange(signal);
          signal.throwIfAborted();
          pending = null;
        }
        if (allowed && choose && filter && mode === use) {
          const refs = [...filter].filter(ref => catalog[use].has(ref));
          if (uniqueChoice && refs.length === 1) note = insert(refs[0], use);
          else note = refs.length ? t.pick : t.unavailable;
        }
        if (!await loadImages(signal)) {
          project = previous;
          history.splice(historySize);
          selected = project.layers.length - 1;
          mode = project.base ? 'sticker' : 'background';
          note = t.large;
          await loadImages(signal);
        }
        signal.throwIfAborted();
        paint();
        shelf();
        feedback(note || (quiet && message) || t.hint);
      } catch {
        if (current !== request || disposed) return;
        reset();
        feedback(t.failure);
      } finally {
        clearTimeout(timeout);
        if (current === request) { busy = false; controls(); }
      }
    }
    function place(ref) {
      if (!interactive()) return;
      const role = mode;
      void run(() => insert(ref, role), { choose: role === 'background' && use === 'sticker' });
    }
    async function save(signal) {
      const output = document.createElement('canvas');
      draw(output, false);
      const blob = await new Promise(resolve => output.toBlob(resolve, 'image/png'));
      output.width = 0;
      signal.throwIfAborted();
      if (!blob) return t.saveError;
      // Revocation may have happened during asynchronous PNG encoding.
      if (!await refresh(signal)) return t.unavailable;
      signal.throwIfAborted();
      const link = document.createElement('a');
      link.download = 'collage.png';
      link.href = URL.createObjectURL(blob);
      document.body.append(link);
      link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      dirty = false;
      return t.saved;
    }
    function patchLayer(patch) {
      project = { ...project, layers: project.layers.map((layer, i) => i === selected ? { ...layer, ...patch } : layer) };
      draw(canvas, true);
    }
    function point(event) {
      const rect = canvas.getBoundingClientRect();
      return { x: (event.clientX - rect.left) * canvas.width / rect.width, y: (event.clientY - rect.top) * canvas.height / rect.height };
    }
    function moveTo(x, y) {
      const layer = selectedLayer();
      const box = bounds(layer, canvas, images.get(layer.ref));
      const limited = (position, size, total) => Math.min(total - size / 2, Math.max(position, size / 2)) / total;
      patchLayer({ x: limited(x, box.w, canvas.width), y: limited(y, box.h, canvas.height) });
    }
    on(canvas, 'pointerdown', event => {
      if (!interactive() || !selectedLayer() || !event.isPrimary || event.button !== 0) return;
      const p = point(event);
      let dx = 0, dy = 0, picked = false;
      for (let i = project.layers.length - 1; i >= 0; i--) {
        const layer = project.layers[i], box = bounds(layer, canvas, images.get(layer.ref));
        if (p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h) continue;
        selected = i;
        picked = true;
        dx = box.x + box.w / 2 - p.x; dy = box.y + box.h / 2 - p.y;
        paint();
        break;
      }
      drag = { project, id: event.pointerId, dx, dy, picked, x: p.x, y: p.y };
      canvas.setPointerCapture(event.pointerId);
    });
    function dragTo(event) {
      const p = point(event);
      moveTo(p.x + drag.dx, p.y + drag.dy);
    }
    on(canvas, 'pointermove', event => {
      if (drag?.id === event.pointerId) dragTo(event);
    });
    on(canvas, 'pointerup', event => {
      if (drag?.id !== event.pointerId) return;
      const p = point(event);
      if (drag.picked && p.x === drag.x && p.y === drag.y) return cancelDrag();
      dragTo(event);
      remember(drag.project);
      drag = null;
      paint();
    });
    function cancelDrag() {
      if (!drag) return;
      project = drag.project;
      drag = null;
      paint();
    }
    on(canvas, 'lostpointercapture', cancelDrag);
    on(canvas, 'pointercancel', cancelDrag);
    on(canvas, 'keydown', event => {
      if (!interactive() || !selectedLayer() || drag) return;
      const offset = { ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1] }[event.key];
      if (!offset) return;
      event.preventDefault(); event.stopPropagation();
      const step = event.shiftKey ? 10 : 1;
      const layer = selectedLayer();
      remember(project);
      moveTo(layer.x * canvas.width + step * offset[0], layer.y * canvas.height + step * offset[1]);
      controls();
    });
    on(ui.layers, 'change', () => {
      selected = Number(ui.layers.value);
      paint();
    });
    on(ui.size, 'input', () => {
      if (!interactive()) return;
      resizing ||= project;
      patchLayer({ size: Number(ui.size.value) });
      ui.percent.textContent = ui.size.value + '%';
    });
    function finishResize() {
      if (resizing) remember(resizing);
      resizing = null;
      controls();
    }
    on(ui.size, 'change', finishResize);
    on(ui.size, 'blur', finishResize);
    on(ui.remove, 'click', () => {
      if (!interactive()) return;
      void run(() => change({ ...project, layers: project.layers.filter((_, i) => i !== selected) }));
    });
    on(ui.undo, 'click', () => {
      if (!interactive() || !history.length) return;
      void run(() => {
        const previous = history.pop();
        if (reconcile(previous, catalog) !== previous) return t.unavailable;
        project = previous;
        selected = project.layers.length - 1;
        if (!project.base) mode = 'background';
        dirty = true;
      });
    });
    on(ui.save, 'click', () => { if (interactive() && project.base) void run(save); });
    on(ui.sticker, 'click', () => tab('sticker'));
    on(ui.background, 'click', () => tab('background'));
    on(ui.search, 'input', () => { if (interactive()) shelf(); });
    on(ui.all, 'click', () => { filter = null; tab(mode); });
    on(ui.close, 'click', dismiss);
    on(dialog, 'cancel', event => { event.preventDefault(); dismiss(); });
    on(dialog, 'close', close);
    function hide() {
      current?.abort(); current = null;
      reset();
      feedback(t.offline);
    }
    function resume() {
      if (!document.hidden && !disposed) void run();
    }
    on(ui.retry, 'click', resume);
    on(document, 'visibilitychange', () => document.hidden ? hide() : resume());
    on(root, 'offline', hide);
    on(root, 'online', resume);
    on(root, 'pagehide', close);
    active = { close, dismiss, imageUrl };
    document.body.append(dialog);
    dialog.showModal();
    interval = setInterval(() => {
      if (interactive() && !document.hidden) void run(null, { quiet: true });
    }, 20000);
    void run(null, { choose: true });
    return { close };
  }
  root.FamilyComposer = Object.freeze({
    open, close: () => active?.close(),
    closeForDrawing: url => { if (active?.imageUrl === url) active.close(); }
  });
}(typeof window !== 'undefined' ? window : globalThis));
