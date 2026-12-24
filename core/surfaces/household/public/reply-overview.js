'use strict';

// A layout over existing personal cards. A block ID (e.g. b1) is only unique
// inside a turn. Match the actual objects received by this request first.
(function expose(root) {
  const canonical = typeof module === 'object' && module.exports
    ? require('../../../public/js/conversation-written') : root.ConversationWritten;
  const supported = new Set(['text', 'list', 'table', 'code', 'link', 'image', 'page']);
  function resolve(turn, shown, cards) {
    const { written, display, traceId } = turn;
    if (!traceId || written?.sourceTurnId !== traceId || written.status !== 'complete'
      || !Number.isSafeInteger(written.revision) || written.revision < 1
      || !canonical?.valid(written) || !Array.isArray(display)
      || display.length < 2 || display.length > 6 || shown.size !== display.length) return null;

    const byId = new Map();
    for (const card of cards) {
      const block = card._displayBlock;
      if (!shown.has(block)) continue;
      if (!block.id || byId.has(block.id) || !supported.has(block.kind) || block.partial
        || block.from === 'companion' || card._historicalPage) return null;
      byId.set(block.id, card);
    }
    if (byId.size !== display.length || new Set(display.map(block => block?.id)).size !== display.length) return null;
    for (const block of display) {
      const live = byId.get(block?.id)?._displayBlock;
      if (!live || live.kind !== block.kind || live.body !== block.body || block.partial) return null;
    }
    const ordered = [];
    for (const segment of written.segments) {
      if (segment.kind !== 'display') continue;
      const card = byId.get(segment.blockId);
      if (!card) return null;
      ordered.push(card);
      byId.delete(segment.blockId);
    }
    return byId.size ? null : ordered;
  }

  // Ordinary unordered lists only. Never turn a service task, a link or a
  // nested Markdown structure into a control. The original copy source stays
  // on the card. Check marks have no server, history or tool representation.
  function offerChecklist(card) {
    const block = card._displayBlock;
    if (block.kind !== 'list' || block.partial || block.source || block.key || block.from) return;
    const list = card.querySelector('.display-block-markdown > ul:only-child');
    if (!list || list.children.length > 50 || !list.children.length
      || list.querySelector('ul, ol, a, input, pre, table, blockquote, p')) return;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'display-block-action checklist-toggle';
    toggle.textContent = 'Cocher ici';
    toggle.setAttribute('aria-pressed', 'false');
    toggle.title = 'Coches temporaires sur cet écran uniquement';
    const actions = card.querySelector('.display-block-actions');
    actions.prepend(toggle);
    const boxes = [];
    const update = () => {
      const active = list.classList.contains('is-checklist');
      toggle.setAttribute('aria-pressed', String(active));
      toggle.textContent = active ? 'Sur cet écran · ' + boxes.filter(box => box.checked).length + '/' + boxes.length : 'Cocher ici';
    };
    toggle.addEventListener('click', () => {
      const active = list.classList.toggle('is-checklist');
      if (!boxes.length) {
        for (const item of list.children) {
          const label = document.createElement('label'), box = document.createElement('input');
          box.type = 'checkbox';
          box.autocomplete = 'off';
          box.addEventListener('change', update);
          const text = document.createElement('span');
          text.append(...item.childNodes);
          label.append(box, text);
          item.append(label);
          boxes.push(box);
        }
      }
      boxes.forEach(box => { box.hidden = !active; box.disabled = !active; });
      update();
    });
  }
  const api = Object.freeze({ resolve, offerChecklist });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NestorReplyOverview = api;
})(typeof window === 'undefined' ? globalThis : window);
