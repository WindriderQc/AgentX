/* Nestor's conversation inside the WebXR station (/dad?view=station, framed by /station).
   The station opens this very page, out of sight, and drives it through AgentXStationVoice:
   one voice loop, one session, the page's own button. It draws nothing here: the face, the sky
   and the photos would take the headset's graphics for a picture nobody sees. */
(function (root) {
  'use strict';
  const RESTING = ['idle', 'paused', 'error', 'reviewing'];

  function create({ documentRef: doc = root.document, eventTarget = root } = {}) {
    let detail = null;
    const button = () => doc.getElementById('conversationStart');
    const usable = node => !!node && !node.hidden && !node.disabled;
    const state = () => detail?.state || 'idle';
    const active = () => !RESTING.includes(state());
    eventTarget.addEventListener('persona-presence', event => { detail = event.detail; });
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
      pause() { if (!active() || !usable(button())) return false; button().click(); return true; }
    });
  }

  function wanted(location, framed) {
    return framed && location.pathname.replace(/\/+$/, '') === '/dad' && new URLSearchParams(location.search).get('view') === 'station';
  }

  if (typeof module === 'object' && module.exports) { module.exports = { create, wanted }; return; }
  if (!wanted(root.location, root.parent !== root)) return;
  for (const name of ['AvatarDock', 'NestorAmbient', 'NestorFrames', 'NestorIdlePhotos']) root[name] = undefined;
  // A headset may report this page as hidden while it shows the station: the station pauses the
  // microphone itself, when the headset comes off or the visit ends.
  root.ConversationSettings.watchVisibility = () => {};
  root.AgentXStationVoice = create();
})(typeof window === 'undefined' ? globalThis : window);
