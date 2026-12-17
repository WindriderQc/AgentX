/* Read only the selected card. Form fields and arbitrary DOM text never leave
   an embedded page; Analytics explicitly supplies its Core read reference. */
(function (root) {
  'use strict';
  function observe(card) {
    const block = card._displayBlock;
    const base = { contract: 'agentx.presentation/v1', id: card.dataset.presentationId,
      revision: card.dataset.presentationRevision || card.dataset.presentationId, kind: block.kind === 'review' ? 'text' : block.kind, title: card.querySelector('.display-block-title')?.textContent || block.title || '', status: 'visible',
      ...(block.partial && { partial: true }) };
    if (block.kind === 'secret') return { ...base, status: 'unavailable' };
    if (block.kind !== 'page') {
      if (block.kind === 'video') return { ...base, status: 'external', observation: 'metadata_only' };
      if (block.kind === 'image') {
        const image = card.querySelector('img');
        return { ...base, status: image?.complete && image.naturalWidth > 0 ? 'visible'
          : card.querySelector('.conversation-image')?._presentationState?.()
            || (card.querySelector('.display-block-note') ? 'unavailable' : 'loading'), observation: 'pixels_not_supplied' };
      }
      if (block.kind === 'scene') return { ...base, observation: 'caption_only', text: block.title || '' };
      // #1270: the formula with the sliders' current values; Core re-validates it and computes the points.
      if (block.kind === 'math') {
        const text = card._mathText?.() || '';
        return text ? { ...base, observation: 'formula_and_parameters', text } : { ...base, status: 'unavailable' };
      }
      return { ...base, text: block.body.slice(0, 8000), truncated: block.body.length > 8000 };
    }
    const target = card._screenTarget;
    base.page = root.AgentXScreenPages.canonical(target);
    if (card._historicalPage) return { ...base, status: 'unavailable', observation: 'historical_reference',
      historical: { recordedAt: card._historicalPage.recordedAt || null, sourceTurnId: card._historicalPage.sourceTurnId || '' } };
    if (!card._screenFrame) return { ...base, status: 'external' };
    try {
      const doc = card._screenFrame.contentDocument;
      const expected = new URL(root.AgentXScreenPages.url(target), root.location.href);
      if (!doc?.body || doc.location.href === 'about:blank') return { ...base, status: card._screenState?.() || 'loading' };
      if (doc.location.origin !== root.location.origin || doc.location.pathname !== expected.pathname
        || expected.searchParams.get('view') === 'screen' && new URL(doc.location.href).searchParams.get('view') !== 'screen')
        return { ...base, status: 'unavailable' };
      const content = card._screenFrame.contentWindow.AgentXPresentedContent;
      const detail = content?.contract === 'agentx.presentation/v1' ? content : null;
      if (target.page === 'ecosystem' && (new URL(doc.location.href).searchParams.get('app') !== 'ecosystem' || !detail))
        return { ...base, status: 'unavailable' };
      // Analytics publishes its state as soon as its script runs; before that
      // the parsed document has no data to read.
      if (['analytics', 'profiler', 'cluster-schedule'].includes(target.page) && !detail) return { ...base, status: doc.readyState === 'complete' ? 'unavailable' : 'loading' };
      return { ...base, status: detail && detail.state !== 'ready' ? detail.state === 'loading' ? 'loading' : 'unavailable' : 'visible',
        title: String(doc.title || base.title).slice(0, 160),
        headings: Array.from(doc.querySelectorAll('h1,h2,h3')).filter(el => el.getClientRects().length)
          .slice(0, 6).map(el => el.textContent.trim().slice(0, 160)),
        ...(detail && { read: detail.read, filters: detail.filters, selection: detail.selection }),
        ...(target.focus?.section && { focus: root.AgentXScreenPageFocus?.observe(card) || { section: target.focus.section, status: 'unavailable' } }),
        ...(target.page === 'ecosystem' && detail?.observation && { observation: detail.observation }),
        ...(target.page === 'analytics' && { live: card._screenFrame.contentWindow.AgentXPresentedLiveContent }) };
    } catch { return { ...base, status: 'external' }; }
  }
  root.AgentXPresentationObservation = Object.freeze({ observe });
})(typeof window === 'undefined' ? globalThis : window);
