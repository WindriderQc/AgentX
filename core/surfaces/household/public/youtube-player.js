/* Search results wait for an explicit choice. External URLs are built from
   validated IDs only. History stays offline until a video is requested. */
(function (root) {
  'use strict';

  const EMBED = 'https://www.youtube-nocookie.com';
  const VOLUME_STEP = 10;
  const VOICE_START_VOLUME = 20;

  // Speak the iframe player's message protocol directly. No third-party
  // script runs in the personal workspace. Keep the clock on this frame only.
  function playback(frame, voiceStart) {
    let checkInitialVolume = voiceStart;
    let muted, hearing = false, temporaryMute = false;
    let ready = false, current, duration, state, volume, retry;
    function send(message) {
      frame.contentWindow.postMessage(JSON.stringify(message), EMBED);
    }
    function listen() {
      root.addEventListener('message', receive);
      clearTimeout(retry);
      ready = false;
      temporaryMute = false;
      current = duration = state = volume = muted = undefined;
      let attempts = 0;
      function connect() {
        if (ready || !frame.contentWindow) return;
        send({ event: 'listening' });
        if (++attempts < 20) retry = setTimeout(connect, 250);
      }
      connect();
    }
    function receive(event) {
      if (event.origin !== EMBED || event.source !== frame.contentWindow || typeof event.data !== 'string') return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!['initialDelivery', 'infoDelivery', 'onReady'].includes(message?.event)) return;
      ready = true;
      clearTimeout(retry);
      const info = message.info;
      if (Number.isFinite(info?.currentTime) && info.currentTime >= 0) current = info.currentTime;
      if (Number.isFinite(info?.duration) && info.duration > 0) duration = info.duration;
      if (Number.isInteger(info?.playerState)) state = info.playerState;
      if (typeof info?.muted === 'boolean') {
        // A listener who unmutes with the player takes back control.
        if (muted && !info.muted) temporaryMute = false;
        muted = info.muted;
      }
      if (Number.isInteger(info?.volume) && info.volume >= 0 && info.volume <= 100) {
        volume = info.volume;
        // At maximum volume a speakerphone can suppress the next spoken command.
        // Only adjust a new voice autoplay at maximum, never later user changes.
        if (checkInitialVolume && volume === 100 && info.muted === false) {
          send({ event: 'command', func: 'setVolume', args: [VOICE_START_VOLUME] });
        }
        checkInitialVolume = false;
      }
    }
    // Keep the soundtrack out of a spoken command on speakerphones. Only
    // restore sound we silenced ourselves, without changing volume or time.
    function presence({ detail }) {
      const speaking = detail?.state === 'hearing';
      if (hearing === speaking) return;
      hearing = speaking;
      if (!ready || !frame.contentWindow) return;
      if (hearing && muted === false && [1, 3].includes(state)) {
        temporaryMute = true;
        send({ event: 'command', func: 'mute', args: [] });
      } else if (!hearing && temporaryMute) {
        temporaryMute = false;
        send({ event: 'command', func: 'unMute', args: [] });
      }
    }
    root.addEventListener('persona-presence', presence);
    frame.addEventListener('load', listen);
    return {
      paused: () => ready && state === 2,
      control(action, seconds) {
        if (!ready || !frame.contentWindow) return false;
        if (action === 'pause' || action === 'resume') {
          send({ event: 'command', func: action === 'pause' ? 'pauseVideo' : 'playVideo', args: [] });
        } else if (action === 'mute' || action === 'unmute') {
          temporaryMute = false;
          // YouTube's mute preserves the level set by the listener.
          send({ event: 'command', func: action === 'mute' ? 'mute' : 'unMute', args: [] });
        } else if (action === 'volumeUp' || action === 'volumeDown') {
          if (volume === undefined) return false;
          const step = action === 'volumeUp' ? VOLUME_STEP : -VOLUME_STEP;
          const target = Math.max(0, Math.min(100, volume + step));
          send({ event: 'command', func: 'setVolume', args: [target] });
        } else if (action === 'seek' && Number.isFinite(seconds) && current !== undefined
          && [1, 2, 3].includes(state)) {
          // Seeking an unstarted or cued video would implicitly start it.
          const target = Math.max(0, Math.min(duration ?? Infinity, current + seconds));
          send({ event: 'command', func: 'seekTo', args: [target, true] });
        } else return false;
        return true;
      },
      dispose() {
        clearTimeout(retry);
        frame.removeEventListener('load', listen);
        root.removeEventListener('message', receive);
        root.removeEventListener('persona-presence', presence);
      }
    };
  }

  function results({ choices, history, node, choose }) {
    const list = node('ol', 'youtube-choices');
    list.setAttribute('aria-label', 'Vidéos YouTube');
    choices.forEach(({ id, title }, index) => {
      const row = node('li');
      const button = node('button', 'youtube-choice');
      button.type = 'button';
      button.append(node('span', 'youtube-number', String(index + 1)));
      if (!history) {
        const thumbnail = node('img', 'youtube-preview');
        thumbnail.alt = '';
        thumbnail.referrerPolicy = 'no-referrer';
        thumbnail.addEventListener('error', () => thumbnail.remove(), { once: true });
        thumbnail.src = 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg';
        button.append(thumbnail);
      }
      button.append(node('span', 'youtube-title', title));
      button.addEventListener('click', () => choose(index + 1));
      row.append(button);
      list.append(row);
    });
    return list;
  }

  function create({ block, actions, node, history, microphoneActive, heading }) {
    const id = /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(block.body)?.[1];
    const choices = block.choices;
    if (block.partial) return null;
    if (choices === undefined) {
      if (!id) return null;
    } else if (!Array.isArray(choices) || !choices.length || choices.length > 5
      || choices.some(item => typeof item?.id !== 'string' || !/^[\w-]{11}$/.test(item.id)
        || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 200)) return null;

    const originalTitle = heading.textContent;
    const back = node('button', 'display-block-action', 'Retour à la liste');
    back.type = 'button';
    const open = node('a', 'display-block-action', 'Ouvrir sur YouTube');
    open.rel = 'noopener noreferrer';
    const expand = node('button', 'display-block-action', 'Plein écran');
    const exit = node('button', 'display-block-action', 'Quitter le plein écran');
    const load = node('button', 'display-block-action', 'Afficher la vidéo');
    expand.type = exit.type = load.type = 'button';
    actions.append(back, open, expand);
    const player = node('div', 'youtube-player');
    player.append(exit, load);
    const list = choices && results({ choices, history, node, choose });
    if (list) player.append(list);
    let generation = 0, frame = null, remote = null, windowed = false, pending = false, number = 0;
    let fullscreenOnChoice = !history && block.fullscreen === true;

    function controls() {
      back.hidden = !list || !frame;
      open.hidden = expand.hidden = Boolean(list && !frame);
      load.hidden = Boolean(list || frame);
      if (list) list.hidden = Boolean(frame);
      if (open.hidden) {
        open.removeAttribute('href');
        open.removeAttribute('target');
      } else {
        open.href = 'https://www.youtube.com/watch?v=' + (choices ? choices[number - 1].id : id);
        open.target = '_blank';
      }
      heading.textContent = list && frame ? choices[number - 1].title : originalTitle;
    }

    function choose(index, { fullscreen = false, autoplay = false } = {}) {
      if (frame || !choices?.[index - 1]) return false;
      number = index;
      mount(autoplay);
      const large = fullscreen || fullscreenOnChoice;
      fullscreenOnChoice = false;
      if (large) enlarge();
      else {
        frame.focus({ preventScroll: true });
        frame.scrollIntoView({ block: 'center' });
      }
      return true;
    }
    function showList() {
      stop();
      const button = list.children[number - 1]?.firstElementChild;
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest' });
    }

    function mount(autoplay = false) {
      if (frame) return;
      const item = choices ? choices[number - 1] : { id, title: block.title };
      generation++;
      frame = node('iframe', 'youtube-frame');
      frame.title = item.title || 'Vidéo YouTube';
      // Only a play command on this choice delegates autoplay. Leave the
      // standard YouTube controls available if the browser blocks it.
      frame.allow = (autoplay ? 'autoplay; ' : '') + 'fullscreen; encrypted-media; picture-in-picture';
      frame.allowFullscreen = true;
      // YouTube requires an embedding origin. No conversation path or query.
      frame.referrerPolicy = 'strict-origin';
      const params = new URLSearchParams({ playsinline: 1, fs: 1, enablejsapi: 1, origin: root.location.origin });
      if (autoplay) params.set('autoplay', '1');
      frame.src = EMBED + '/embed/' + item.id + '?' + params;
      remote = playback(frame, autoplay && microphoneActive?.());
      player.append(frame);
      controls();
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
      if (expanded() || (list && !frame)) return;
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
      remote?.dispose();
      remote = null;
      frame?.remove();
      frame = null;
      controls();
    }

    if (list) back.addEventListener('click', showList);
    expand.addEventListener('click', enlarge);
    exit.addEventListener('click', shrink);
    load.addEventListener('click', () => mount());
    player._video = { enlarge, shrink, expanded, stop, generation: () => frame ? generation : null, picking: () => Boolean(list && !frame),
      paused: () => remote?.paused() === true,
      control: (action, seconds) => remote?.control(action, seconds) ?? null,
      ...(list && { choose, showList, count: choices.length }) };
    player._dispose = stop;
    if (!history && !list) mount();
    else controls();
    return player;
  }
  // Recheck the selected list after inference. Navigating away, starting
  // playback or replacing the list invalidates the pending choice.
  function playChoice(board, event) {
    const row = board.context()[0];
    if (row?.kind !== 'video' || !row.id || !row.revision || row.id !== event.id || row.revision !== event.revision
      || !Array.isArray(row.titles) || !Number.isInteger(event.number) || event.number < 1 || event.number > row.titles.length) return;
    return board.command('videoChoice', { number: event.number, autoplay: true, fullscreen: event.fullscreen === true });
  }
  // Never send titles, a video ID or custom phrases to the speech service.
  // A paused player still has an active frame. A picker and history do not.
  function listening(board, conversation) {
    if (conversation.selection?.wakeWord && !conversation.captureFollowup) return false;
    const row = board.context()[0];
    return row?.kind === 'video' && !row.partial && !row.historical && row.status === 'external'
      && Number.isSafeInteger(row.player) && row.player > 0;
  }

  root.NestorYoutubePlayer = Object.freeze({ create, playChoice, listening });
})(window);
