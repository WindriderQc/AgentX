'use strict';

// A server-approved composition assigns one presentation per content type.
// Card creation, source selection, history, scopes and actions stay native.
(function expose(root) {
  const expected = { version: 1, list: 'columns', image: 'gallery', table: 'comparison', page: 'reader', mixed: 'overview' };
  function readPlan(value) {
    if (typeof value !== 'string' || value.length > 256) return null;
    try {
      const plan = JSON.parse(value);
      if (Object.keys(plan).length !== Object.keys(expected).length
        || !Object.entries(expected).every(([k, v]) => plan[k] === v)) return null;
      return Object.freeze(plan);
    } catch { return null; }
  }
  const plan = readPlan(root.document?.querySelector?.('meta[name="nestor-layouts"]')?.content);

  function action(card, label, change) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'display-block-action layout-toggle';
    button.textContent = label;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      const pressed = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(pressed));
      change(pressed);
    });
    card.querySelector('.display-block-actions').append(button);
    return button;
  }

  // Hermes can send an explicit list as one plain entry per line. Only
  // promote the single paragraph if Markdown left the source text intact.
  function plainList(card) {
    const { kind, body } = card._displayBlock;
    if (kind !== 'list' || typeof body !== 'string') return null;
    const paragraph = card.querySelector('.display-block-markdown > p:only-child');
    if (!paragraph || paragraph.childElementCount || paragraph.textContent !== body.replace(/\r\n?/g, '\n').replace(/\n$/, '')) return null;
    const lines = paragraph.textContent.split('\n');
    if (lines.length < 2 || lines.some(line => !line.trim() || /[<>\t]|^\s*(?:[-+*•]|\d+[.)])\s/.test(line))) return null;
    const list = document.createElement('ul');
    for (const line of lines) {
      const item = document.createElement('li');
      item.textContent = line;
      list.append(item);
    }
    paragraph.replaceWith(list);
    return list;
  }

  function columns(card) {
    // Preserve the native order when columns reflow.
    const items = card.querySelector('.display-block-markdown > :is(ul,ol):only-child') || plainList(card);
    if (!items || items.children.length < 2 || items.querySelector('ul, ol, pre, table, blockquote, p')) return false;
    const count = items.children.length;
    const total = document.createElement('span');
    total.className = 'list-count';
    total.textContent = count + ' éléments';
    card.querySelector('.display-block-header .display-block-kind').replaceChildren('Liste ', total);
    if (count >= 9) {
      items.classList.add('flow-list');
      action(card, 'Une colonne', pressed => items.classList.toggle('is-linear', pressed));
    }
    return true;
  }

  function gallery(card) {
    const image = card.querySelector('.display-block-figure > img');
    if (!image) return false;
    // Keep the original image, caption, referrer policy and failure listener.
    const viewport = document.createElement('div');
    viewport.className = 'image-viewport';
    image.before(viewport);
    viewport.append(image);
    const zoom = action(card, 'Zoom ×2', pressed => {
      viewport.classList.toggle('is-zoomed', pressed);
      viewport.tabIndex = pressed ? 0 : -1;
      if (pressed) {
        viewport.setAttribute('role', 'region');
        viewport.setAttribute('aria-label', 'Détail de l’image');
        viewport.scrollTo((viewport.scrollWidth - viewport.clientWidth) / 2, (viewport.scrollHeight - viewport.clientHeight) / 2);
      } else {
        viewport.removeAttribute('role');
        viewport.removeAttribute('aria-label');
        viewport.scrollTo(0, 0);
      }
    });
    viewport.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !viewport.classList.contains('is-zoomed')) return;
      event.stopPropagation();
      zoom.click();
      zoom.focus();
    });
    const loaded = () => {
      if (!image.naturalWidth) { zoom.remove(); return; }
      zoom.disabled = false;
    };
    zoom.disabled = true;
    if (image.complete) loaded();
    else {
      image.addEventListener('load', loaded, { once: true });
      image.addEventListener('error', () => zoom.remove(), { once: true });
    }
    return true;
  }

  function enhance(card) {
    const block = card._displayBlock;
    if (!plan || !block || block.partial || block.from === 'companion' || card.dataset.openui) return;
    const kind = block.kind === 'text' ? 'list' : block.kind;
    const layout = Object.hasOwn(plan, kind) ? plan[kind] : null;
    const applied = (layout === 'columns' && columns(card))
      || (layout === 'comparison' && root.NestorComparison?.enhance(card))
      || (layout === 'gallery' && gallery(card))
      || (layout === 'reader' && card._screenFrame);
    if (applied) card.dataset.openui = layout;
  }

  // Pair adjacent material only within the existing verified reply. Never
  // infer a relationship between images from different turns on a shared board.
  function arrange(region, ordered) {
    if (!plan) return;
    delete region.dataset.openui;
    delete region.dataset.pair;
    region.querySelector('.reference-lead')?.classList.remove('reference-lead');
    if (!ordered.length) return;
    const layouts = ordered.map(card => card.dataset.openui);
    if (!layouts.some(Boolean)) return;
    region.dataset.openui = plan.mixed;
    // A two-card comparison can also share the row with a list.
    const beside = layouts.length === 2 && layouts.includes('columns') ? 'columns' : 'reader';
    const reference = layouts.indexOf(beside), table = layouts.indexOf('comparison');
    const start = Math.min(reference, table);
    if (start >= 0 && Math.abs(reference - table) === 1 && layouts.every((view, i) =>
      i === reference || i === table || view === 'columns' || view === 'gallery')) {
      region.dataset.pair = 'reference';
      // Finish an odd prefix on its own row so the pair stays together.
      if (start % 2) ordered[start - 1].classList.add('reference-lead');
    } else if (layouts.every(view => view === 'gallery')) {
      region.dataset.pair = 'gallery';
    }
  }

  const api = Object.freeze({ readPlan, enhance, arrange });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NestorContentLayouts = api;
})(typeof window === 'undefined' ? globalThis : window);
