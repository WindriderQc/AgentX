/* Nestor's conversation inside the WebXR station (/dad?view=station, framed by /station).
   The station opens this very page, out of sight, and drives it through AgentXStationVoice:
   one voice loop, one session, the page's own button. It draws nothing here: the face, the sky
   and the photos would take the headset's graphics for a picture nobody sees.
   What he shows and what he asks are read from this page's own cards. An answer presses the card's
   own button, once, and only Refuse or Allow once: Always allow is given on the page itself. */
(function (root) {
  'use strict';
  const RESTING = ['idle', 'paused', 'error', 'reviewing'];
  const ANSWERS = ['deny', 'once'];
  const WEB_PICTURE = '/api/voice-personas/private/visuals/web?';

  // The headset draws a picture only from this origin: Core reads a web picture it showed.
  function address(src, origin = root.location?.origin) {
    try {
      const url = new URL(src, origin);
      if (url.origin === origin) return url.pathname + url.search;
      return url.protocol === 'https:' ? WEB_PICTURE + new URLSearchParams({ url: url.href }) : '';
    } catch { return ''; }
  }

  function create({ documentRef: doc = root.document, eventTarget = root } = {}) {
    let detail = null;
    const button = () => doc.getElementById('conversationStart');
    const usable = node => !!node && !node.hidden && !node.disabled;
    const state = () => detail?.state || 'idle';
    const active = () => !RESTING.includes(state());
    eventTarget.addEventListener('persona-presence', event => { detail = event.detail; });
    const requests = () => Array.from(doc.querySelectorAll?.('.conversation-approval') || []).filter(card => card._approval);
    // The oldest request still waiting; with none, the last one answered, which says what became of it.
    const request = () => { const cards = requests(); return cards.find(card => !card._approval().answered) || cards.at(-1) || null; };
    const level = read => { const value = Number(read?.()); return Number.isFinite(value) ? Math.max(0, value) : 0; };
    return Object.freeze({
      version: 1,
      // A plain snapshot, read by the station at each frame: nothing to subscribe to, nothing to leak.
      read: () => ({
        ready: active() || usable(button()), state: state(), active: active(), asleep: !!detail?.sample?.asleep?.(),
        input: level(detail?.sample?.input), speech: level(() => detail?.sample?.speech?.()?.amplitude),
        words: doc.getElementById('conversationStatus')?.textContent?.trim() || ''
      }),
      start() { if (active() || !usable(button())) return false; button().click(); return true; },
      pause() { if (!active() || !usable(button())) return false; button().click(); return true; },
      approval: () => request()?._approval() || null,
      answer(id, choice) {
        const card = request(), asked = card?._approval();
        if (!ANSWERS.includes(choice) || !asked || asked.id !== id || asked.answered) return false;
        const press = Array.from(card.querySelectorAll('button')).find(row => row.dataset.choice === choice);
        if (!usable(press)) return false;
        press.click(); return true;
      },
      // The newest picture of the board: its address on this origin once it can be seen, or the words that stand for it.
      picture() {
        const card = doc.querySelector?.('.display-block[data-kind="image"]');
        if (!card) return null;
        const text = selector => card.querySelector(selector)?.textContent?.trim() || '';
        const image = card.querySelector('figure:not([hidden]) img:not([hidden])');
        return { key: card.dataset.presentationId, title: text('.display-block-title'), url: image ? address(image.src) : '',
          words: text('p.display-block-note') || text('figcaption') };
      }
    });
  }

  function wanted(location, framed) {
    return framed && location.pathname.replace(/\/+$/, '') === '/dad' && new URLSearchParams(location.search).get('view') === 'station';
  }

  if (typeof module === 'object' && module.exports) { module.exports = { address, create, wanted }; return; }
  if (!wanted(root.location, root.parent !== root)) return;
  for (const name of ['AvatarDock', 'NestorAmbient', 'NestorFrames', 'NestorIdlePhotos']) root[name] = undefined;
  // A headset may report this page as hidden while it shows the station: the station pauses the
  // microphone itself, when the headset comes off or the visit ends.
  root.ConversationSettings.watchVisibility = () => {};
  root.AgentXStationVoice = create();
})(typeof window === 'undefined' ? globalThis : window);
