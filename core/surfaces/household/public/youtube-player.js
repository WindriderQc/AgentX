/* A live personal video and its history reference share only the canonical
   watch link. Never load an address from a message as a frame source. */
(function (root) {
  'use strict';

  function create({ block, actions, node, history }) {
    const id = /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(block.body)?.[1];
    if (!id || block.partial) return null;

    const open = node('a', 'display-block-action', 'Ouvrir sur YouTube');
    open.href = block.body;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    const expand = node('button', 'display-block-action', 'Plein écran');
    const exit = node('button', 'display-block-action', 'Quitter le plein écran');
    const load = node('button', 'display-block-action', 'Afficher la vidéo');
    expand.type = exit.type = load.type = 'button';
    actions.append(open, expand);
    const player = node('div', 'youtube-player');
    player.append(exit, load);
    let frame = null, windowed = false, pending = false;

    function mount() {
      if (frame) return;
      frame = node('iframe', 'youtube-frame');
      frame.title = block.title || 'Vidéo YouTube';
      frame.allow = 'fullscreen; encrypted-media; picture-in-picture';
      frame.allowFullscreen = true;
      // YouTube requires an embedding origin. No conversation path or query.
      frame.referrerPolicy = 'strict-origin';
      frame.src = 'https://www.youtube-nocookie.com/embed/' + id + '?playsinline=1&fs=1';
      player.append(frame);
      load.hidden = true;
    }
    const native = () => frame && document.fullscreenElement === frame;
    const expanded = () => Boolean(windowed || native() || pending);

    function shrink() {
      pending = false;
      if (native()) document.exitFullscreen().catch(() => {});
      if (!windowed) return;
      windowed = false;
      if (player.hasAttribute('popover')) {
        player.hidePopover();
        player.removeAttribute('popover');
      }
      player.classList.remove('is-windowed');
      expand.focus({ preventScroll: true });
    }

    // Speech has no transient user activation. Fill the visual viewport in
    // the top layer without moving the iframe or reloading playback.
    function fillWindow() {
      windowed = true;
      player.classList.add('is-windowed');
      if (player.showPopover) {
        player.setAttribute('popover', 'manual');
        try { player.showPopover(); } catch { player.removeAttribute('popover'); }
      }
      exit.focus({ preventScroll: true });
    }
    async function enlarge() {
      if (expanded()) return;
      mount();
      if (frame.requestFullscreen && document.fullscreenEnabled && root.navigator.userActivation?.isActive !== false) {
        const current = frame;
        pending = true;
        try {
          await current.requestFullscreen();
          if (!pending && document.fullscreenElement === current) await document.exitFullscreen();
          return;
        } catch {
          if (!pending || current !== frame || !player.isConnected) return;
        } finally { pending = false; }
      }
      fillWindow();
    }
    function stop() {
      shrink();
      frame?.remove();
      frame = null;
      load.hidden = false;
    }

    expand.addEventListener('click', enlarge);
    exit.addEventListener('click', shrink);
    load.addEventListener('click', mount);
    player._video = { enlarge, shrink, expanded, stop };
    player._dispose = stop;
    if (!history) mount();
    return player;
  }
  root.NestorYoutubePlayer = Object.freeze({ create });
})(window);
