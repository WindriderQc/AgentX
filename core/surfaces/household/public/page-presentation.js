'use strict';

// All personal content shares one workspace. It sits where Famille's "Pages and
// images" zone sits, at the top of the conversation, with every card stacked.
// The selected card is the one Nestor reads and screen commands act on.
// Keep frames in place when switching so their scroll position, forms and
// running interface survive.
(function exposePagePresentation(root) {
  function mount({ visual }) {
    const layout = visual.closest?.('.conversation-layout');
    if (!layout) return null;
    const region = document.createElement('section');
    region.className = 'page-presentation conversation-board conversation-visual';
    region.hidden = true;
    region.setAttribute('aria-label', 'Pages and images');
    region.innerHTML = `<header class="page-presentation-toolbar">
      <h2 class="display-board-heading">Pages and images</h2>
      <label>Contenu <select aria-label="Contenu affiché"></select></label>
      <div class="page-presentation-actions">
        <button type="button" class="button" data-action="pin" aria-pressed="false">Épingler la vue</button>
        <button type="button" class="button" data-action="expand" aria-pressed="false">Agrandir</button>
        <button type="button" class="button" data-action="toggle" aria-expanded="false" aria-controls="conversationPageBoard">Afficher le contenu</button>
      </div>
      <p class="page-presentation-feedback" role="status" aria-live="polite"></p>
    </header><section id="conversationPageBoard" class="page-presentation-board conversation-board"></section>`;
    visual.before(region);
    const board = region.querySelector('.page-presentation-board');
    const picker = region.querySelector('select');
    const toggle = region.querySelector('[data-action="toggle"]');
    const expand = region.querySelector('[data-action="expand"]');
    const pin = region.querySelector('[data-action="pin"]');
    const manual = () => root.dispatchEvent(new CustomEvent('nestor-presentation-user-change'));
    const feedback = region.querySelector('.page-presentation-feedback');
    let cards = [], latest = null, selected = null, conversationBusy = false;

    // The read-only task frame discards profile data when hidden or closed.
    // Only visibility crosses this same-origin boundary, never profile content.
    function notifyTaskFrames() {
      for (const card of cards) {
        const page = card._screenTarget?.page;
        if (!['kids-tasks', 'ecosystem'].includes(page)) continue;
        const frame = card.querySelector('iframe'); if (!frame) continue;
        if (!frame._taskVisibilityBound) { frame._taskVisibilityBound = true; frame.addEventListener('load', notifyTaskFrames); }
        const visible = !document.hidden && !document.querySelector('.nestor-idle-photos:not([hidden])') && region.classList.contains('is-active') && selected === card;
        if (page === 'kids-tasks') {
          const taskVisible = visible && document.body.dataset.avatarView !== 'plein';
          frame.contentWindow?.postMessage({ type: 'agentx.page-visibility', visible: taskVisible }, root.location.origin);
        }
        else {
          try { frame.contentWindow?.AgentXEcosystemConversation?.update({ visible, busy: conversationBusy }); } catch { /* only a same-origin guide participates */ }
        }
      }
    }

    const conversation = event => {
      const busy = event.detail?.conversationBusy === true;
      if (busy === conversationBusy) return;
      conversationBusy = busy; notifyTaskFrames();
    };
    const question = () => {
      for (const card of cards) {
        if (card._screenTarget?.page !== 'ecosystem') continue;
        try { card.querySelector('iframe')?.contentWindow?.AgentXEcosystemConversation?.pause(); } catch { /* unavailable frame */ }
      }
    };
    root.addEventListener('persona-presence', conversation);
    root.addEventListener('nestor-question-start', question);
    document.addEventListener('visibilitychange', notifyTaskFrames);
    root.addEventListener('nestor-idle-photos-visibility', notifyTaskFrames);
    function present(active) {
      region.classList.toggle('is-active', active);
      toggle.textContent = active ? 'Fermer le contenu' : 'Afficher le contenu';
      toggle.setAttribute('aria-expanded', String(active));
      board.hidden = !active;
      expand.hidden = !active;
      root.dispatchEvent(new CustomEvent('nestor-page-presentation'));
      if (!active) { selected?._video?.stop(); setExpanded(false); }
      notifyTaskFrames();
    }
    function setExpanded(expanded) {
      region.classList.toggle('is-expanded', expanded);
      expand.setAttribute('aria-pressed', String(expanded)); expand.textContent = expanded ? 'Réduire' : 'Agrandir';
    }
    // Every card stays visible, as in Famille. Selecting one marks it and scrolls
    // the zone's own list to it; the page itself does not move.
    function select(card, { scroll = true } = {}) {
      if (selected !== card) selected?._video?.stop();
      selected = card;
      cards.forEach(item => {
        item.hidden = false;
        item.dataset.selected = String(item === card);
        if (item === card) item.setAttribute('aria-current', 'true'); else item.removeAttribute('aria-current');
      });
      picker.value = String(cards.indexOf(card));
      notifyTaskFrames();
      if (scroll) root.requestAnimationFrame?.(() => {
        const list = card.parentElement;
        if (selected !== card || !list || !card.isConnected) return;
        list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top;
      });
    }
    // Touching a card makes it the one Nestor reads and commands act on.
    board.addEventListener('pointerdown', event => {
      const card = event.target.closest?.('.display-block');
      if (!card || card === selected || !cards.includes(card)) return;
      manual(); select(card, { scroll: false });
    });
    toggle.addEventListener('click', () => { manual(); present(!region.classList.contains('is-active')); });
    picker.addEventListener('change', () => { manual(); select(cards[Number(picker.value)]); present(true); });
    pin.addEventListener('click', () => {
      const pinned = pin.getAttribute('aria-pressed') !== 'true'; pin.setAttribute('aria-pressed', String(pinned));
      pin.textContent = pinned ? 'Vue épinglée' : 'Épingler la vue'; manual();
    });
    expand.addEventListener('click', () => { manual(); setExpanded(!region.classList.contains('is-expanded')); });
    region.addEventListener('keydown', event => {
      if (event.key === 'Escape' && region.classList.contains('is-active')) {
        event.preventDefault(); manual();
        if (selected?._video?.expanded()) selected._video.shrink();
        else { present(false); toggle.focus(); }
      }
    });

    // The full-screen avatar can cover a selected task page. Navigation
    // removes the workspace and releases its listeners.
    const observer = new MutationObserver(() => {
      if (document.body.dataset.avatarView === 'plein') selected?._video?.stop();
      if (region.isConnected) { notifyTaskFrames(); return; }
      observer.disconnect();
      root.removeEventListener('persona-presence', conversation);
      root.removeEventListener('nestor-question-start', question);
      document.removeEventListener('visibilitychange', notifyTaskFrames);
      root.removeEventListener('nestor-idle-photos-visibility', notifyTaskFrames);
      root.dispatchEvent(new CustomEvent('nestor-page-presentation'));
    });
    observer.observe(layout.closest('#app'), { childList: true });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-avatar-view'] });

    // Spoken and typed screen commands (#924) act through the same controls.
    const commands = root.NestorPresentationCommands?.create({ region, picker, feedback, cards: () => cards,
      selected: () => selected, select, present, setExpanded });
    const command = (action, options) => {
      const result = commands?.command(action, options) ?? null;
      if (result) manual();
      return result;
    };

    // A typed request may leave the browser scrolled to its composer below
    // this workspace. Reveal the selected drawing frame as soon as it opens.
    function revealImage() {
      const card = selected, image = card?.dataset.kind === 'image' && card.querySelector('img');
      if (document.hidden) return;
      const reveal = () => {
        if (selected === card && card.isConnected && region.classList.contains('is-active') && !document.hidden) region.scrollIntoView({ block: 'start' });
      };
      if (card?.querySelector('.conversation-drawing-frame:not([hidden])') || (image?.complete && image.naturalWidth)) reveal();
      else image?.addEventListener('load', reveal, { once: true });
    }

    return { board, command, revealImage, selected: () => selected, canFollow: () => pin.getAttribute('aria-pressed') !== 'true', active: () => region.classList.contains('is-active'), update(next) {
      cards = next;
      region.hidden = !cards.length;
      picker.replaceChildren(...cards.map((card, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = card.querySelector('.display-block-title')?.textContent
          || (card._screenTarget && root.AgentXScreenPages.label(card._screenTarget))
          || ({ text: 'Note', list: 'Liste', table: 'Tableau', code: 'Code', image: 'Image', scene: 'Scène', secret: 'Secret', link: 'Lien', math: 'Graphique' }[card.dataset.kind] || 'Contenu');
        return option;
      }));
      if (!cards.length) {
        latest = selected = null; pin.setAttribute('aria-pressed', 'false'); pin.textContent = 'Épingler la vue';
        present(false); return;
      }
      picker.closest('label').hidden = cards.length < 2;
      const added = cards[0] !== latest;
      select(added || !cards.includes(selected) ? cards[0] : selected, { scroll: added });
      latest = cards[0];
      if (added) present(true);
      else board.hidden = !region.classList.contains('is-active');
    } };
  }
  root.NestorPagePresentation = Object.freeze({ mount });
}(typeof window !== 'undefined' ? window : globalThis));
