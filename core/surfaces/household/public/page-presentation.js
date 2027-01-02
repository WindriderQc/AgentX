'use strict';

// All personal content shares one workspace. It sits where Famille's "Pages and
// images" zone sits. Complete replies can group their own cards on wide screens.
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
        <button type="button" class="button" data-action="overview" aria-pressed="false" hidden>Vue d’ensemble</button>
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
    const overview = region.querySelector('[data-action="overview"]');
    let interaction = 0;
    const manual = () => { interaction++; root.dispatchEvent(new CustomEvent('nestor-presentation-user-change')); };
    const feedback = region.querySelector('.page-presentation-feedback');
    let cards = [], latest = null, selected = null, conversationBusy = false;
    let stack = [], group = [];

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
    // Scroll the retained workspace, never the document or a live frame.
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
    // Touch and keyboard navigation must agree on the command target.
    function targetCard(event) {
      const card = event.target.closest?.('.display-block');
      if (!card || !cards.includes(card)) return;
      if (card === selected) { interaction++; return; }
      manual(); select(card, { scroll: false });
    }
    board.addEventListener('pointerdown', targetCard);
    board.addEventListener('focusin', targetCard);
    board.addEventListener('click', event => {
      if (region.classList.contains('is-expanded') || event.target.closest('.image-viewport.is-zoomed') || !event.target.matches('.reply-member .display-block-figure img')) return;
      targetCard(event);
      manual(); setExpanded(true); expand.focus();
    });
    toggle.addEventListener('click', () => { manual(); present(!region.classList.contains('is-active')); });
    picker.addEventListener('change', () => { manual(); select(cards[Number(picker.value)]); present(true); });
    pin.addEventListener('click', () => {
      const pinned = pin.getAttribute('aria-pressed') !== 'true'; pin.setAttribute('aria-pressed', String(pinned));
      pin.textContent = pinned ? 'Vue épinglée' : 'Épingler la vue'; manual();
    });
    expand.addEventListener('click', () => { manual(); setExpanded(!region.classList.contains('is-expanded')); });
    overview.addEventListener('click', () => {
      manual();
      setExpanded(false);
      arrange(!region.classList.contains('is-overview'));
      select(selected);
      present(true);
    });
    region.addEventListener('keydown', event => {
      if (event.key === 'Escape' && region.classList.contains('is-active')) {
        event.preventDefault(); manual();
        if (selected?._video?.expanded()) selected._video.shrink();
        else if (region.matches('.is-overview.is-expanded')) { setExpanded(false); expand.focus(); }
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

    // Use CSS order instead of moving nodes. Reparenting a frame would reload it.
    function arrange(enabled) {
      region.classList.toggle('is-overview', enabled);
      const compact = card => ['text', 'list', 'link', 'image'].includes(card.dataset.kind);
      region.classList.toggle('three-across', enabled && group.slice(0, 3).filter(compact).length === 3
        && group.slice(3).every(card => !compact(card)));
      overview.hidden = !group.length;
      overview.setAttribute('aria-pressed', String(enabled));
      cards = enabled ? [...group, ...stack.filter(card => !group.includes(card))] : stack;
      group.forEach((card, index) => {
        card.classList.toggle('reply-member', enabled);
        card.style.order = enabled ? String(index - group.length) : '';
      });
      root.NestorContentLayouts?.arrange(region, enabled ? group : []);
      picker.replaceChildren(...cards.map((card, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = card.querySelector('.display-block-title')?.textContent
          || (card._screenTarget && root.AgentXScreenPages.label(card._screenTarget))
          || ({ text: 'Note', list: 'Liste', table: 'Tableau', code: 'Code', image: 'Image', scene: 'Scène', secret: 'Secret', link: 'Lien', math: 'Graphique' }[card.dataset.kind] || 'Contenu');
        return option;
      }));
    }

    let generation = 0;
    function beginReply() {
      const epoch = ++generation;
      const shown = new Set(), start = interaction;
      const pinned = pin.getAttribute('aria-pressed') === 'true' ? selected : null;
      return {
        include(block) { shown.add(block); },
        failed() {
          if (epoch !== generation) return;
          generation++;
          feedback.textContent = shown.size ? 'Réponse interrompue. Aperçu incomplet, non validé.'
            : 'Écran non actualisé. La vue précédente reste affichée.';
          region.dataset.stale = 'true';
        },
        complete(turn, defer = false) {
          if (epoch !== generation) return;
          if (shown.size && (turn?.written?.status === 'partial' || turn?.written?.gap)) return this.failed();
          if (shown.size && region.dataset.stale) { delete region.dataset.stale; feedback.textContent = ''; }
          const tools = root.NestorReplyOverview;
          if (!tools || !region.isConnected || !shown.size) return;
          const ordered = tools.resolve(turn, shown, stack);
          if (!ordered || !ordered.includes(latest)) return;
          if (defer) {
            const deadline = Date.now() + 3500;
            return plan => {
              if (epoch !== generation || Date.now() > deadline || interaction !== start || pinned
                  || !region.isConnected || region.clientWidth < 700 || document.hidden || !region.matches('.is-active:not(.is-expanded)')
                  || plan.traceId !== turn.traceId || plan.revision !== turn.written.revision
                  || !['stack', 'overview'].includes(plan.mode) || !Array.isArray(plan.ids)
                  || ordered.length !== plan.ids.length || !ordered.includes(latest)
                  || ordered.some((card, i) => !card.isConnected || card._displayBlock.id !== plan.ids[i])) return false;
              region.classList.toggle('is-vertical', plan.mode === 'stack');
              this.complete(turn);
              return region.classList.contains('is-overview');
            };
          }
          group = ordered;
          const automatic = interaction === start && !pinned && !document.hidden
            && region.matches('.is-active:not(.is-expanded)') && region.clientWidth >= 700;
          arrange(automatic);
          const keep = interaction === start && pinned && stack.includes(pinned);
          select(automatic ? group[0] : keep ? pinned : selected, { scroll: automatic || keep });
          // Reaching the composer below the transcript may have scrolled the
          // response out of view. Delayed image loads never own this decision.
          if (automatic) root.requestAnimationFrame(() => {
            if (interaction === start && selected === ordered[0] && region.isConnected
              && region.matches('.is-active.is-overview') && !document.hidden) region.scrollIntoView({ block: 'start' });
          });
        }
      };
    }

    return { board, command, revealImage, beginReply, selected: () => selected, canFollow: () => pin.getAttribute('aria-pressed') !== 'true', active: () => region.classList.contains('is-active'), update(next) {
      region.classList.remove('is-vertical');
      if (!next.length) { delete region.dataset.stale; feedback.textContent = ''; }
      group.forEach(card => { card.classList.remove('reply-member'); card.style.order = ''; });
      group = [];
      stack = next;
      arrange(false);
      region.hidden = !cards.length;
      if (!cards.length) {
        latest = selected = null; pin.setAttribute('aria-pressed', 'false'); pin.textContent = 'Épingler la vue';
        present(false); return;
      }
      picker.closest('label').hidden = cards.length < 2;
      const added = cards[0] !== latest;
      const keep = pin.getAttribute('aria-pressed') === 'true' && cards.includes(selected);
      select(keep ? selected : added || !cards.includes(selected) ? cards[0] : selected, { scroll: added && !keep });
      latest = cards[0];
      if (added) present(true);
      else board.hidden = !region.classList.contains('is-active');
    } };
  }
  root.NestorPagePresentation = Object.freeze({ mount });
}(typeof window !== 'undefined' ? window : globalThis));
