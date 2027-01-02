'use strict';

// "On screen": what Nestor shows rather than says (#167). Blocks arrive from
// the reply stream as `show` events, or with a restored turn. Nothing here is
// ever handed to speech. A secret is masked until explicitly revealed and is
// only available live; a restored one says it was not retained.
(function exposeDisplayBoard(root) {
  const MAX_BLOCKS = 30;
  const KIND_LABELS = { text: 'Note', list: 'List', table: 'Table', code: 'Code', link: 'Link', secret: 'Secret', review: 'Proposition', image: 'Image', video: 'YouTube', scene: '3D', page: 'Page', math: 'Math' };
  const STAGE_WAIT_MS = 4000;
  const markdownLinks = typeof module === 'object' && module.exports
    ? require('../../../public/js/markdown-links') : root.AgentXMarkdownLinks;
  let sequence = 0;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  // Models write **bold** even on screen: show it as emphasis, never as asterisks.
  function inlineText(parent, value) {
    String(value).split(/\*\*([^*\n]+)\*\*/).forEach((part, index) => {
      if (!part) return;
      if (index % 2) parent.append(node('strong', '', part));
      else parent.append(document.createTextNode ? document.createTextNode(part) : node('span', '', part));
    });
    return parent;
  }

  function safeUrl(value) {
    if (/^\/images\?operation=[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(String(value || ''))) return value;
    try {
      const url = new URL(/^www\./i.test(value) ? 'https://' + value : value);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function tableBody(body) {
    // A native table may also contain a caption, paragraphs, lists or a
    // second table. Keep every run in source order, with inert text fallback.
    const lines = body.split(/\r?\n/);
    const isRow = line => line.trimStart().startsWith('|');
    if (!lines.some(isRow)) return node('pre', 'display-block-text', body);
    const parts = [];
    for (let i = 0; i < lines.length;) {
      const start = i, tabular = isRow(lines[i]);
      while (i < lines.length && isRow(lines[i]) === tabular) i++;
      const run = lines.slice(start, i);
      if (!tabular && !run.some(line => line.trim())) continue;
      if (!tabular || run.some(line => line.includes('\\|'))) {
        parts.push(node('pre', 'display-block-text', run.join('\n')));
        continue;
      }
      const rows = run.map(line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()));
      // Only discard an actual Markdown delimiter row following the header.
      if (rows.length > 2 && rows[1].length === rows[0].length
          && rows[1].every(cell => /^:?-{3,}:?$/.test(cell))) rows.splice(1, 1);
      parts.push(tableRows(rows));
    }
    if (parts.length === 1) return parts[0];
    const content = node('div', 'display-block-mixed');
    content.append(...parts);
    return content;
  }

  function tableRows(rows) {
    const wrap = node('div', 'display-block-table');
    wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Tableau');
    const table = node('table');
    rows.forEach((cells, index) => {
      const tr = node('tr');
      cells.forEach(cell => tr.append(inlineText(node(index === 0 ? 'th' : 'td'), cell)));
      table.append(tr);
    });
    wrap.append(table);
    return wrap;
  }

  // External links stay plain text in Famille unless the household turned
  // them on next to "Hey Nestor" in the voice workshop (owner decision).
  const FAMILY_LINKS_KEY = 'household.space.family.links';
  function linksClickable(space) {
    if (space !== 'family') return true;
    try { return root.localStorage?.getItem(FAMILY_LINKS_KEY) === 'clickable'; } catch { return false; }
  }

  function linkBody(body, space) {
    const list = node('div', 'display-block-links');
    const clickable = linksClickable(space);
    const appendLink = (value, label = value) => {
      const href = safeUrl(value);
      if (!href || !clickable) { list.append(node('span', '', label === value ? value : `${label} (${value})`)); return; }
      const link = node('a', '', label);
      link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';
      list.append(link);
    };
    const appendWords = text => text.split(/\s+/).filter(Boolean).forEach(value => appendLink(value));
    let offset = 0;
    for (const link of markdownLinks.scan(body).links) {
      appendWords(body.slice(offset, link.start));
      appendLink(link.url, link.label);
      offset = link.end;
    }
    appendWords(body.slice(offset));
    return list;
  }

  function copyButton(text) {
    const button = node('button', 'display-block-action', 'Copy');
    button.type = 'button';
    button.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; }
      catch { button.textContent = 'Copy failed'; }
      setTimeout(() => { button.textContent = 'Copy'; }, 1500);
    });
    return button;
  }

  function secretBody(block, actions) {
    if (block.redacted || !block.body) return node('p', 'display-block-note', 'Shown once, masked, and not kept.');
    const value = node('code', 'display-block-secret', '•'.repeat(12));
    value.dataset.masked = 'true';
    const reveal = node('button', 'display-block-action', 'Show');
    reveal.type = 'button';
    reveal.addEventListener('click', () => {
      const masked = value.dataset.masked === 'true';
      value.textContent = masked ? block.body : '•'.repeat(12);
      value.dataset.masked = String(!masked);
      reveal.textContent = masked ? 'Hide' : 'Show';
    });
    actions.append(reveal, copyButton(block.body));
    return value;
  }

  // A picture Core found; the model never supplied its address. Web images load
  // directly over https without a referrer, household files through Core.
  function isFramePhoto(block) {
    return block.source === 'photos' && (block.key?.startsWith('family-picture:') || block.image?.url?.startsWith('/api/photos/frame/'));
  }
  function pictureUrl(block, space) {
    const url = block.status === 'found' && block.image?.url;
    if (!url) return '';
    if (isFramePhoto(block)) {
      return space === 'family' && /^\/api\/photos\/frame\/lookup\/[A-Za-z0-9_-]{43}\/image$/.test(url) ? url : '';
    }
    if (block.source === 'family-task') {
      const frame = /^\/api\/photos\/frame\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/image$/i;
      return space === 'family' && frame.test(url) ? url : '';
    }
    // A published family plant card (#1707): its photo or illustration, served by Core.
    if (block.source === 'family-plant') {
      return space === 'family' && /^\/api\/family\/plants\/[a-f0-9]{24}\/(?:photos\/[a-f0-9]{24}|illustration)$/.test(url) ? url : '';
    }
    return /^\/api\/voice-personas\/(?:family|private)\/visuals\/(?:file|generated)\?/.test(url) ? url : safeUrl(url);
  }
  function imageBody(block, space, language) {
    if (block.source === 'local' && root.ConversationImages) return root.ConversationImages.create(block, { space, language });
    const image = block.image;
    const taskPhoto = block.source === 'family-task' || block.source === 'family-plant';
    const framePhoto = isFramePhoto(block);
    const missing = language === 'en' ? 'This photo is no longer available.' : 'Cette photo n’est plus disponible.';
    const href = pictureUrl(block, space);
    if (taskPhoto && !href) return node('p', 'display-block-note', block.body);
    if (!href) return node('p', 'display-block-note', framePhoto ? missing : 'No image found for “' + block.body + '”.');
    const figure = node('figure', 'display-block-figure');
    const img = node('img');
    img.src = href; img.alt = block.title || block.body; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => figure.replaceChildren(node('p', 'display-block-note', framePhoto ? missing : taskPhoto && language !== 'en'
      ? (block.source === 'family-plant' ? 'L’image de cette plante est indisponible.' : 'La photo de cette tâche est indisponible.') : 'This image is no longer available.')), { once: true });
    const caption = node('figcaption', 'display-block-caption');
    caption.append(node('span', '', image.sourceLabel || block.source || ''));
    const origin = safeUrl(image.origin);
    if (origin && linksClickable(space)) {
      const link = node('a', '', image.originTitle || 'Source');
      link.href = origin; link.target = '_blank'; link.rel = 'noopener noreferrer';
      caption.append(link);
    } else if (image.originTitle) caption.append(node('span', '', image.originTitle));
    figure.append(img, caption);
    return figure;
  }

  // A math picture (#131) drawn by GraphysX's <llmx-stage>, relayed with the avatar module.
  // Its receipt goes back to the avatar dock, which records it on the family turn; without
  // the 3D element the caption stays as the picture, and that is recorded too.
  function sceneBody(block, space) {
    const holder = node('div', 'display-block-stage');
    const caption = node('p', 'display-block-stage-caption', block.title || '');
    holder.append(caption);
    const receipt = value => root.dispatchEvent(new CustomEvent('persona-scene-receipt', { detail: { space, receipt: value } }));
    // The GraphysX v1 embed supports addition/count only. Keep subtraction
    // visible without depending on the optional 3D renderer.
    const { schema, kind, a, b } = block.scene;
    if (schema === 'agentx.math-scene.v1' && kind === 'subtract'
      && Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a <= 20 && b >= 0 && b <= a) {
      const cubes = node('div', 'display-subtraction-cubes');
      cubes.setAttribute('aria-hidden', 'true');
      for (let index = 0; index < a; index += 1) {
        const removed = index >= a - b;
        cubes.append(node('span', removed ? 'is-removed' : 'is-remaining', removed ? '×' : '■'));
      }
      holder.prepend(cubes);
      root.requestAnimationFrame(() => { if (holder.isConnected) receipt({ status: 'applied' }); });
      return holder;
    }
    const registry = root.customElements;
    const ready = registry?.get('llmx-stage') ? Promise.resolve(true)
      : registry ? Promise.race([registry.whenDefined('llmx-stage').then(() => true), new Promise(resolve => setTimeout(() => resolve(false), STAGE_WAIT_MS))])
        : Promise.resolve(false);
    ready.then(defined => {
      if (!defined) { receipt({ status: 'rejected', reason: 'no-face' }); return; }
      const stage = document.createElement('llmx-stage');
      stage.addEventListener('llmx-scene-applied', () => receipt({ status: 'applied' }), { once: true });
      stage.addEventListener('llmx-scene-rejected', event => receipt({ status: 'rejected',
        reason: event.detail?.reason === 'out-of-bounds' ? 'out-of-bounds' : 'unavailable' }), { once: true });
      stage.addEventListener('llmx-stage-error', () => { stage.remove(); holder.classList.remove('has-stage'); receipt({ status: 'rejected', reason: 'no-face' }); }, { once: true });
      stage.scene = block.scene;
      holder.classList.add('has-stage');
      holder.prepend(stage);
    });
    return holder;
  }

  // Rebuild destinations from the active catalogue and the same Family page
  // allowlist Core uses to validate reply blocks.
  function pageTarget(block, space) {
    const pages = root.AgentXScreenPages;
    const target = pages?.parse(block.body);
    return target && (space === 'personal' || pages.FAMILY_PAGE_IDS.includes(target.page)) ? target : null;
  }

  // In Family the avatar can cover the visual board while leaving the frame
  // mounted. Like the personal workspace, send only its presentation visibility.
  function watchFamilyTaskFrame(frame) {
    const doc = frame.ownerDocument;
    const view = doc?.defaultView;
    if (!view) return;
    const events = new AbortController();
    const options = { signal: events.signal };
    const update = () => {
      if (!frame.isConnected) return stop();
      const visible = !doc.hidden && doc.body.dataset.avatarView !== 'plein'
        && !doc.querySelector('.nestor-idle-photos:not([hidden])');
      frame.contentWindow?.postMessage({ type: 'agentx.page-visibility', visible }, view.location.origin);
    };
    const observer = new view.MutationObserver(update);
    const stop = () => { events.abort(); observer.disconnect(); };
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-avatar-view'] });
    const app = doc.getElementById('app');
    if (app) observer.observe(app, { childList: true });
    frame.addEventListener('load', update, options);
    doc.addEventListener('visibilitychange', update, options);
    view.addEventListener('nestor-idle-photos-visibility', update, options);
    view.addEventListener('pageshow', update, options);
    return stop;
  }

  function pageBody(block, target, actions, presentationId, space) {
    const pages = root.AgentXScreenPages;
    const href = pages.url(target);
    const holder = node('div', 'display-page-holder');
    const timings = root.AgentXJourneyTimings;
    if (['diskx', 'ecosystem'].includes(target.page)) timings?.open(presentationId, target.page);
    const host = href.startsWith('/') ? '' : new URL(href).host;
    const destination = host ? host + ' · ' : '';
    const open = node('a', 'display-block-action', 'Ouvrir dans un onglet');
    open.href = pages.url(target, { screen: false });
    open.target = '_blank'; open.rel = 'noopener noreferrer';
    open.addEventListener('click', () => pages.keepsConversation(target) && root.dispatchEvent(new CustomEvent('nestor-guided-visit', {
      detail: { page: target.page, label: pages.label(target) }
    })));
    actions.append(open);
    const status = node('p', 'display-block-note');
    status.setAttribute('role', 'status');
    holder.append(status);
    if (pages.mode(target) !== 'frame') {
      holder.dataset.state = 'external';
      status.textContent = destination + 'Nestor ne voit pas le contenu de cet onglet.';
      return holder;
    }
    const messages = {
      loading: 'Chargement de la page…',
      visible: 'Page affichée.',
      unavailable: 'Vue indisponible. Essayez « Ouvrir dans un onglet ».',
      external: 'Nestor ne peut pas vérifier ce cadre externe. S’il reste vide, ouvrez l’onglet.'
    };
    function showState(state) {
      if (holder.dataset.state === state) return;
      holder.dataset.state = state;
      status.textContent = destination + messages[state];
    }
    showState(host ? 'external' : 'loading');
    const frame = node('iframe', 'display-block-page');
    let frameHref = href;
    if (target.page === 'ecosystem') {
      const source = new URL(href, root.location.href); source.searchParams.set('presentation', presentationId);
      frameHref = source.pathname + source.search + source.hash;
    }
    frame.src = frameHref;
    frame.title = block.title || pages.label(target); frame.loading = 'lazy';
    frame.referrerPolicy = 'no-referrer';
    if (!href.startsWith('/')) frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    let stopTimings, reads;
    const events = new AbortController();
    const reset = () => { reads?.abort(); stopTimings?.(); stopTimings = null; };
    const refresh = () => {
      const result = root.AgentXPresentationObservation?.inspectPage?.(target, frame, host ? 'external' : 'unavailable');
      showState(result?.status || (host ? 'external' : 'unavailable'));
    };
    frame.addEventListener('load', () => {
      reset();
      timings?.mark(presentationId, 'frameLoadedAt');
      refresh();
      try {
        if (host || !frame.contentDocument) return;
        reads = new AbortController();
        frame.contentWindow.addEventListener('agentx-screen-read', refresh, { signal: reads.signal });
        const child = frame.contentWindow.AgentXJourneyTimings;
        const update = () => timings?.absorb(presentationId, child?.snapshot().presentations[0]);
        update(); stopTimings = child?.subscribe(update);
      } catch { /* A cross-origin redirect supplies no read events or timing receipt. */ }
    }, { signal: events.signal });
    frame.addEventListener('error', () => { reset(); showState('unavailable'); }, { signal: events.signal });
    const expand = node('button', 'display-block-action display-page-expand', 'Agrandir');
    expand.type = 'button';
    expand.addEventListener('click', () => {
      const expanded = frame.classList.contains('is-expanded');
      if (expanded) frame.classList.remove('is-expanded'); else frame.classList.add('is-expanded');
      expand.textContent = expanded ? 'Agrandir' : 'Réduire';
    });
    actions.append(expand);
    holder.append(frame);
    holder._screenFrame = frame;
    holder._screenTarget = target;
    const stopVisibility = space === 'family' && target.page === 'kids-tasks' && href.startsWith('/')
      ? watchFamilyTaskFrame(frame) : null;
    holder._dispose = () => { events.abort(); stopVisibility?.(); reset(); frame.src = 'about:blank'; };
    return holder;
  }

  function render(block, { secrets, space = 'personal', language, microphoneActive, history = null, onOpen = null, requestedAt = null }) {
    if (!block || (block.kind === 'scene' ? !block.scene : typeof block.body !== 'string') || (block.kind === 'secret' && !secrets)) return null;
    if (block.kind === 'video' && space !== 'personal') return null;
    if (block.kind === 'review' && (space !== 'personal' || block.from !== 'companion')) return null;
    const target = block.kind === 'page' ? pageTarget(block, space) : null;
    if (block.kind === 'page' && !target) return null;
    const card = node('article', 'display-block');
    card._displayBlock = block;
    card.dataset.presentationId = root.crypto?.randomUUID?.() || 'content-' + Date.now().toString(36) + '-' + (++sequence);
    card.dataset.kind = block.kind;
    const header = node('header', 'display-block-header');
    header.append(node('span', 'display-block-kind', KIND_LABELS[block.kind] || KIND_LABELS.text));
    const title = (typeof block.title === 'string' && block.title.trim()) || (target && root.AgentXScreenPages.label(target))
      || ({ text: 'Note', list: 'Liste', table: 'Tableau', code: 'Code', image: 'Image', scene: 'Scène', secret: 'Secret', link: 'Liens', math: 'Graphique' }[block.kind] || 'Contenu');
    header.append(node('strong', 'display-block-title', (history ? 'Historique · ' : '') + title));
    if (block.from === 'companion') header.append(node('span', 'display-block-note', 'Suggestion du contexte'));
    if (block.partial) header.append(node('span', 'display-block-note', 'Contenu partiel'));
    const actions = node('div', 'display-block-actions');
    header.append(actions);
    let content;
    if (block.kind === 'secret') content = secretBody(block, actions);
    else if (block.kind === 'video') {
      content = root.NestorYoutubePlayer?.create({ block, actions, node, history, microphoneActive, heading: header.querySelector('.display-block-title') });
      if (!content) return null;
      card._video = content._video;
    }
    else if (block.kind === 'image') content = imageBody(block, space, language);
    else if (block.kind === 'scene') content = sceneBody(block, space);
    else if (block.kind === 'page') content = history
      ? root.NestorPageHistory?.create({ block, target, turn: history, onOpen })
        || node('p', 'display-block-note', 'Référence historique. Cette référence ne charge pas la page actuelle.')
      : pageBody(block, target, actions, card.dataset.presentationId, space);
    else if (block.kind === 'math') {
      // #1270: drawn from its validated formula; without the plotter the formula stays readable.
      content = root.NestorMathPlot ? root.NestorMathPlot.create(block) : node('pre', 'display-block-code', block.body);
      actions.append(copyButton(block.body));
    }
    else {
      if (block.kind === 'table') content = tableBody(block.body);
      else if (block.kind === 'link') content = linkBody(block.body, space);
      else if (block.kind === 'code') { content = node('pre', 'display-block-code'); content.append(node('code', '', block.body)); }
      else content = root.AgentXPresentationMarkdown
        ? root.AgentXPresentationMarkdown.render(node('div', 'display-block-text display-block-markdown'), block.body, { links: linksClickable(space) })
        : inlineText(node('div', 'display-block-text'), block.body);
      if (block.kind === 'review' && !root.NestorPresentationCollaboration?.review(block, { content, actions, space })) return null;
      actions.append(copyButton(block.body));
    }
    card.append(header, content);
    card._dispose = content._dispose;
    card._screenFrame = content._screenFrame;
    card._screenTarget = block.kind === 'page' ? target : null;
    if (history && block.kind === 'page') card._historicalPage = content._historicalPage || {};
    if (requestedAt && block.kind === 'page') {
      const note = node('p', 'display-block-note', `Vue actuelle demandée le ${requestedAt} · lecture distincte de l’historique.`);
      header.append(note); card.dataset.requestedAt = requestedAt;
    }
    if (space === 'personal' && card._screenFrame && target?.focus?.section) {
      root.AgentXScreenPageFocus?.bind(card);
    }
    card._screenState = () => content.dataset.state;
    if (content._mathText) card._mathText = content._mathText;
    return card;
  }

  function create(container, { secrets = false, kinds = null, heading = 'On screen', space = 'personal', getLanguage, microphoneActive, onChange = null } = {}) {
    const list = node('div', 'display-board-list');
    container.replaceChildren(node('h2', 'display-board-heading', heading), list);
    const update = () => { container.hidden = !list.childElementCount; onChange?.(Array.from(list.children)); };
    const board = {
      add(block, { restoring = false, recovered = false, turn = {}, requestedAt = null } = {}) {
        if (kinds && !kinds.includes(block?.kind)) return false;
        if (!restoring && !requestedAt && space === 'personal' && block?.kind === 'page') {
          const existing = Array.from(list.children).find(card => card.dataset.selected === 'true' && root.AgentXScreenPageFocus?.present(card, block));
          if (existing) { update(); return true; }
        }
        const history = restoring && space === 'personal' && ['page', 'video'].includes(block?.kind) ? turn : null;
        const card = render(block, { secrets, space, language: getLanguage?.(), microphoneActive, history, requestedAt,
          onOpen: current => board.add(current, { requestedAt: new Date().toISOString() }) });
        if (!card) return false;
        if (!restoring && !recovered && !requestedAt) root.NestorContentLayouts?.enhance(card);
        if (space === 'family' && block.kind === 'page') {
          // One guided view at a time: hidden 3D frames must not keep animating.
          Array.from(list.children).filter(child => child.dataset.kind === 'page')
            .forEach(child => { child._dispose?.(); child.remove(); });
          const close = node('button', 'display-block-action', 'Fermer la page'); close.type = 'button';
          close.onclick = () => { card._dispose?.(); card.remove(); update(); };
          card.querySelector('.display-block-actions').append(close);
        }
        // A keyed block replaces its previous card: one live 3D picture, not one per turn.
        // A page keeps one live frame per page name, refocused by the newest block.
        const pageKey = block.kind === 'page' ? `${history ? 'history:' : ''}page:${card._screenTarget.page}` : '';
        const key = (history || requestedAt) && pageKey ? pageKey
          : block.key || (block.operation?.id ? `image:${block.operation.id}` : pageKey);
        if (key) {
          card.dataset.key = key;
          Array.from(list.children).filter(child => child.dataset?.key === key).forEach(child => { child._dispose?.(); child.remove(); });
        }
        // A drawing rediscovered on reconnect may predate the visible resumed task.
        if (recovered && space === 'family' && list.children[0]?.dataset.key === 'family-tidy-photo') {
          list.insertBefore(card, list.children[1] || null);
        } else list.prepend(card);
        while (list.childElementCount > MAX_BLOCKS) { list.lastElementChild._dispose?.(); list.lastElementChild.remove(); }
        update();
        return true;
      },
      restore(blocks = [], turn = {}) { (Array.isArray(blocks) ? blocks : []).forEach(block => board.add(block, { restoring: true, turn })); },
      has: key => Array.from(list.children).some(child => child.dataset?.key === key),
      context() {
        if (container.hidden) return [];
        // A stacked workspace marks the card in focus; that card is what is "shown".
        const focused = Array.from(list.children).find(card => card.dataset?.selected === 'true' && !card.hidden);
        const visible = focused ? [focused] : Array.from(list.children).filter(card => !card.hidden);
        if (root.AgentXPresentationObservation) return visible.slice(0, 1).map(root.AgentXPresentationObservation.observe);
        return visible.filter(card => card._screenTarget).slice(0, 3).map(card => {
          const target = card._screenTarget, base = { page: target.page, status: 'unavailable' };
          if (card._historicalPage) return base;
          if (!card._screenFrame) return { ...base, status: 'external' };
          try {
            const doc = card._screenFrame.contentDocument;
            const expected = new URL(root.AgentXScreenPages.url(target), root.location.href);
            if (!doc?.body || doc.location.origin !== root.location.origin || doc.location.pathname !== expected.pathname) return base;
            return { ...base, status: 'visible', title: String(doc.title || '').slice(0, 160),
              headings: Array.from(doc.querySelectorAll('h1,h2,h3')).filter(el => el.getClientRects().length)
                .slice(0, 6).map(el => el.textContent.trim().slice(0, 160)) };
          } catch { return { ...base, status: 'external' }; }
        });
      },
      clear() { Array.from(list.children).forEach(child => child._dispose?.()); list.replaceChildren(); update(); }
    };
    update();
    return board;
  }

  // Nestor has one selected content workspace. Family retains its existing
  // scoped boards and permissions; there is no second presentation store.
  function createScreen({ text, visual }, { secrets = false, space = 'personal', getLanguage, microphoneActive } = {}) {
    const presentation = space === 'personal' ? root.NestorPagePresentation?.mount({ visual }) : null;
    if (presentation) {
      text.hidden = visual.hidden = true;
      const board = create(presentation.board, { secrets, space, getLanguage, microphoneActive, heading: 'Contenu', onChange: presentation.update });
      return { add(block) {
        const added = board.add(block);
        if (added && block.kind === 'list') root.NestorReplyOverview?.offerChecklist(presentation.selected());
        if (added && block.kind === 'image') presentation.revealImage?.();
        if (added && block.kind === 'video') {
          const card = presentation.selected();
          if (block.fullscreen && !block.choices) card._video.enlarge();
          else root.requestAnimationFrame(() => {
            if (card === presentation.selected() && card.isConnected && presentation.active() && !card._video.expanded()) {
              card.scrollIntoView({ block: 'center' });
            }
          });
        }
        return added;
      }, restore: board.restore, has: board.has, beginReply: presentation.beginReply,
        canFollow: presentation.canFollow, command: presentation.command,
        addCompanion(block) {
          if (!presentation.canFollow()) return false;
          const current = presentation.active() ? board.context()[0] : null;
          if (block.kind === 'page' && current?.kind === 'page' && current.page === block.body) return true;
          if (block.kind === 'page' && current?.kind === 'page') {
            const card = presentation.selected?.() || presentation.board.querySelector('.display-block:not([hidden])');
            if (root.NestorPresentationCollaboration?.focus(card, block)) return true;
          }
          return board.add(block);
        },
        context: () => presentation.active() ? board.context() : [], clear: board.clear };
    }
    const boards = [create(text, { secrets, space, kinds: ['text', 'list', 'table', 'code', 'link', 'secret'] }),
      create(visual, { secrets, space, getLanguage, microphoneActive, kinds: ['page', 'image', 'video', 'scene', 'math'], heading: 'Pages and images' })];
    // The zone that drew last holds what is "shown" now, so Nestor reads a math card's
    // sliders even when an older note is still in the text zone.
    let latest = null;
    const add = (block, options) => {
      const drawn = boards.filter(board => board.add(block, options));
      if (drawn.length) latest = drawn[0];
      return drawn.length > 0;
    };
    return {
      // True when one of the zones drew the block.
      add,
      restore: blocks => (Array.isArray(blocks) ? blocks : []).forEach(block => add(block)),
      has: key => boards.some(board => board.has(key)),
      context: () => (latest ? [latest, ...boards.filter(board => board !== latest)] : boards).flatMap(board => board.context()).slice(0, 3),
      clear: () => { latest = null; boards.forEach(board => board.clear()); }
    };
  }

  root.DisplayBoard = Object.freeze({ create, createScreen, render, safeUrl });
}(typeof window !== 'undefined' ? window : globalThis));
