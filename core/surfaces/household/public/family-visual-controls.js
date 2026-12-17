'use strict';
(function (root) {
  // Use only the active, explicit drawing in this conversation. Recovered
  // history, private images and the ambient frame are not default targets.
  function drawing(host, session) {
    const stage = host.querySelector('.conversation-stage');
    const visual = host.querySelector('#conversationVisual');
    if (!session || !visual || visual.hidden || stage?.dataset.shown !== 'visual') return;
    const cards = Array.from(visual.querySelectorAll('.display-block')).filter(card => !card.hidden);
    const current = cards.find(card => card.dataset.selected === 'true') || cards[0];
    const url = current?.querySelector('.conversation-image[data-family-drawing="ready"] img:not([hidden])')?.getAttribute('src');
    const prefix = '/api/voice-personas/family/sessions/' + encodeURIComponent(session.sessionId) + '/images/';
    if (url?.startsWith(prefix) && /^[0-9a-f-]{36}\/image$/.test(url.slice(prefix.length))) return url;
  }

  function mount({ host, language, getSession }) {
    if (!root.FamilyComposer || !host.querySelector('[data-family-conversation]')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.id = 'conversationVisuals';
    button.setAttribute('aria-haspopup', 'dialog');
    const locale = () => language.value === 'en' ? 'en' : 'fr';
    function refresh() { button.textContent = locale() === 'en' ? 'Stickers & backgrounds' : 'Autocollants et fonds'; }
    language.addEventListener('change', refresh);
    refresh();
    function open(event) {
      const imageUrl = drawing(host, getSession());
      const use = event?.use || (imageUrl ? 'sticker' : 'background');
      if (!['sticker', 'background'].includes(use)) return;
      if (event?.choices && (!Array.isArray(event.choices) || !event.choices.length)) return;
      if (event?.plan) {
        if (!imageUrl) {
          const status = host.querySelector('#conversationStatus');
          if (status) status.textContent = locale() === 'en' ? 'Show a finished drawing first.' : 'Affiche d’abord un dessin terminé.';
          return;
        }
        return root.FamilyComposer.open({ language: event.language || locale(), imageUrl, plan: event.plan });
      }
      root.FamilyComposer.open({ language: event?.language || locale(), use,
        ...(use === 'sticker' && imageUrl && { imageUrl }), ...(event?.choices && { choices: event.choices }) });
    }
    // Bind the plan to this live card only. A late render can be reopened
    // manually but must not interrupt a later turn, a hidden tab or an edit.
    function planned(card, plan, current) {
      const sessionId = getSession()?.sessionId;
      return { ...card, openLogos(imageUrl, automatic) {
        if (!sessionId || sessionId !== getSession()?.sessionId || imageUrl !== card.operation.statusUrl + '/image') return;
        if (automatic && (!current() || document.hidden || document.querySelector('dialog[open]') ||
            drawing(host, getSession()) !== imageUrl)) return;
        root.FamilyComposer.open({ language: locale(), imageUrl, plan });
      } };
    }
    button.addEventListener('click', () => open());
    host.querySelector('.conversation-toolbar').append(button);
    return { open, planned, close: () => root.FamilyComposer.close() };
  }

  root.FamilyVisualControls = { mount };
})(window);
