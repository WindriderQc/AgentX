/* Nestor's docked avatar: the GraphysX <llmx-face> beside Super Dad and Famille.
   The dock observes the conversation (persona-presence / persona-activity) and
   pushes agentx.presence.v1 to the face. The face module is relayed by Household
   itself; without it (unconfigured, offline, no WebGL) a 2D orb reacts instead.
   A math picture is paced here (it starts on Nestor's first word) but drawn in
   the page's Images zone: the dock publishes it as persona-scene and records the
   zone's persona-scene-receipt for the family turn (#131, #168).
   In the interactive scene Nestor fills the screen, steps into the top right corner
   when he shows something, and a tap on him brings the page and its menus. Full screen
   also shows the household clock, his last reply and a line to type to him. */
(function (root) {
  'use strict';
  const MODES = ['scene', 'bulle', 'quart', 'moitie'];
  const DEFAULT_MODE = 'scene';
  const DEFAULT_TINT = '#52cfc5';
  const MODULE_URL = '/api/household/avatar/llmx-face.js';
  // A math picture waits for Nestor's first word so the cubes move while he explains them;
  // a silent or text-only turn still shows it after this long.
  const SCENE_HOLD_MS = 2500;
  const IDLE_RETURN_MS = 120000;
  const BUSY_STATES = new Set(['starting', 'hearing', 'transcribing', 'waiting', 'thinking', 'preparing', 'speaking', 'reviewing', 'resuming', 'recovering']);
  const storageKey = space => 'household.avatar.' + space + '.layout';

  // A software WebGL context can start successfully but stall microphone
  // delivery for seconds. Test the same low-power preference as the portrait
  // before assembling it. Keep the result local and release this tiny context.
  function softwareRendering(doc) {
    let gl;
    try {
      const canvas = doc.createElement('canvas');
      canvas.width = canvas.height = 1;
      gl = canvas.getContext?.('webgl2', { powerPreference: 'low-power' });
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return !!info && /\b(?:swiftshader|llvmpipe|softpipe|microsoft basic render driver|software rasterizer)\b/i
        .test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
    } catch { return false; }
    finally {
      try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* Optional extension. */ }
    }
  }

  // Conversation states (browser-conversation.js) → the face's observable phases.
  // Nestor rests with his eyes closed until he is activated (idle, starting,
  // resuming) and while he waits for "Hey Nestor"; he opens them on the first
  // word of his greeting, or when the wake word is heard.
  function phaseFor(state, { generating = false, hostBusy = false, asleep = false } = {}) {
    if (state === 'speaking') return 'speaking';
    if (asleep || ['idle', 'starting', 'resuming'].includes(state)) return 'sleeping';
    if (state === 'listening' || state === 'hearing') return 'listening';
    if (state === 'error') return 'error';
    if (['transcribing', 'waiting', 'thinking', 'preparing'].includes(state)) {
      if (hostBusy) return 'sleeping';
      return generating ? 'generating' : 'waiting';
    }
    return 'idle';
  }

  // Streamed characters over the last second, as approximate tokens per second.
  function createTokenMeter(now = () => Date.now(), windowMs = 1000) {
    const samples = [];
    const prune = at => { while (samples.length && at - samples[0].at > windowMs) samples.shift(); };
    return {
      add(chars) { const at = now(); samples.push({ at, chars: Math.max(0, chars | 0) }); prune(at); },
      rate() { const at = now(); prune(at); return samples.reduce((sum, s) => sum + s.chars, 0) / 4 / (windowMs / 1000); },
      active() { prune(now()); return samples.length > 0; },
      reset() { samples.length = 0; }
    };
  }

  // What the picture says, for its caption and when the 3D picture is unavailable.
  function sceneCaption(scene) {
    if (!scene) return '';
    if (scene.kind === 'add') return `${scene.a} + ${scene.b} = ${scene.a + scene.b}`;
    if (scene.kind === 'subtract') return `${scene.a} − ${scene.b} = ${scene.a - scene.b}`;
    return scene.kind === 'count' ? `Counting to ${scene.to}` : '';
  }

  // The scene's three views: plein (Nestor fills the screen), montre (he stands in the corner
  // beside what he shows) and menu (the page, its menus and the transcript). Something shown
  // while the page is open stays there; closing the page returns to it. Voice sleep changes
  // the face's animation, not what is shown. Only app inactivity can return without a click.
  function nextView(view, event, shown = false) {
    if (event === 'return-full' || event === 'idle-return') return 'plein';
    if (event === 'tap') return view === 'menu' ? (shown ? 'montre' : 'plein') : 'menu';
    if (view === 'menu') return view;
    if (event === 'show') return 'montre';
    return ['close', 'clear'].includes(event) ? 'plein' : view;
  }

  function readMode(space) {
    try {
      const saved = root.localStorage?.getItem(storageKey(space));
      if (MODES.includes(saved) || saved === 'cache') return saved;
    } catch { /* storage blocked: session default */ }
    return DEFAULT_MODE;
  }

  function saveMode(space, mode) {
    try { root.localStorage?.setItem(storageKey(space), mode); } catch { /* per-viewer convenience only */ }
  }

  let facePromise = null;
  function loadFace() {
    if (root.customElements?.get('llmx-face')) return Promise.resolve(true);
    if (!facePromise) {
      facePromise = import(MODULE_URL).then(() => true).catch(() => { facePromise = null; return false; });
    }
    return facePromise;
  }

  // The scene clock in the device's language, 24-hour: { time: '14:05', date: 'Sunday, November 1' }.
  function clockText(date = new Date(), locale = undefined) {
    return {
      time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date),
      date: new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric' }).format(date)
    };
  }

  function mount({ space = 'personal', documentRef = root.document, status = null, onTap = null, onSend = null, idleReturnMs = IDLE_RETURN_MS, nowMs = () => root.performance.now() } = {}) {
    const doc = documentRef;
    root.AvatarDock.current?.dispose();
    const family = space === 'family';
    const dock = doc.createElement('aside');
    dock.className = 'avatar-dock';
    dock.setAttribute('aria-label', family ? 'Nestor, face' : 'Your agent, face');
    dock.innerHTML = `<div class="avatar-dock-stage"><div class="avatar-dock-orb" aria-hidden="true"></div></div>
      <div class="avatar-dock-bar" role="toolbar" aria-label="Face size">
        <button type="button" data-mode="bulle" title="Bulle" aria-label="Bulle">●</button>
        <button type="button" data-mode="quart" title="Quart d’écran" aria-label="Quart d’écran">◱</button>
        <button type="button" data-mode="moitie" title="Demi-écran" aria-label="Demi-écran">◧</button>
        <button type="button" data-mode="cache" title="Masquer l’avatar" aria-label="Masquer l’avatar">×</button>
      </div>`;
    const returnFull = doc.createElement('button');
    returnFull.type = 'button';
    returnFull.className = 'avatar-return-full';
    returnFull.textContent = 'Avatar plein écran';
    returnFull.setAttribute('aria-keyshortcuts', 'Control+Alt+N');
    // The scene's own controls stay reachable on a touchscreen, where nothing hovers.
    const sceneBar = doc.createElement('div');
    sceneBar.className = 'avatar-scene-bar';
    sceneBar.setAttribute('role', 'toolbar');
    sceneBar.setAttribute('aria-label', family ? 'Nestor' : 'Your agent');
    // A tap anywhere on Nestor opens the page, so the bar holds what a tap cannot do:
    // typing to him, and closing what he shows.
    sceneBar.innerHTML = `<p class="avatar-scene-status" aria-hidden="true"></p>
      <p class="avatar-scene-reply" aria-hidden="true" hidden></p>
      <div class="avatar-scene-actions"><form class="avatar-scene-input"${onSend ? '' : ' hidden'}><label class="sr-only" for="avatarSceneMessage">Message to ${family ? 'Nestor' : 'your agent'}</label><input id="avatarSceneMessage" type="text" maxlength="4000" autocomplete="off" enterkeyhint="send" placeholder="Write to ${family ? 'Nestor' : 'your agent'}…"><button type="submit">Send</button></form>${family ? '' : '<div class="avatar-scene-agent-switch"></div>'}<button type="button" data-scene="close" aria-label="Close display" hidden>Close</button></div>`;
    // The household's clock while Nestor fills the screen. A space may add a short reading
    // beside the date in .avatar-scene-line (Famille adds the weather).
    const clock = doc.createElement('div');
    clock.className = 'avatar-scene-clock';
    clock.innerHTML = '<time class="avatar-scene-time"></time><div class="avatar-scene-line"><span class="avatar-scene-date"></span></div>';
    doc.body.append(dock, sceneBar, clock, returnFull);
    const execution = root.AvatarExecution?.mount({ container: sceneBar, space, documentRef: doc });
    const sceneStatus = sceneBar.querySelector('.avatar-scene-status');
    const sceneReply = sceneBar.querySelector('.avatar-scene-reply');
    const sceneInput = sceneBar.querySelector('#avatarSceneMessage');
    const sceneClose = sceneBar.querySelector('[data-scene=close]');
    const renderClock = () => {
      const now = new Date(), text = clockText(now);
      clock.querySelector('.avatar-scene-time').textContent = text.time;
      clock.querySelector('.avatar-scene-time').setAttribute('datetime', now.toISOString());
      clock.querySelector('.avatar-scene-date').textContent = text.date;
    };
    renderClock();
    const clockTimer = setInterval(renderClock, 15000);
    const stage = dock.querySelector('.avatar-dock-stage');
    stage.tabIndex = -1;
    const orb = dock.querySelector('.avatar-dock-orb');
    // The mask's receipt for the current picture and the recorded turn it belongs to (#131);
    // sent once both are known, in whichever order they arrive.
    let pendingReceipt = null, recordedTurn = null, heldScene = null, sceneTimer = null;
    let face = null, faceStatus = 'idle', useCloud = false, lastFacePresence = null, lastOrbLevel = null;
    let mode = readMode(space), disposed = false, view = 'plein', shown = false, pagePresented = false;
    let state = 'idle', hostBusy = false, toolPulses = 0, tint = DEFAULT_TINT, sample = null;
    const editable = element => element?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
    const photosShowing = () => Boolean(doc.querySelector?.('.nestor-idle-photos:not([hidden])'));
    let lastActivity = nowMs(), composing = false, pointerHeld = false;
    const touch = () => { lastActivity = nowMs(); };
    const controls = new AbortController(), listen = { capture: true, passive: true, signal: controls.signal };
    const protectedView = () => {
      const active = doc.activeElement;
      const draft = sceneInput.value.length || doc.getElementById('conversationMessage')?.value?.length
        || doc.querySelector?.('#conversationDraftFiles:not(:empty)');
      return doc.hidden || doc.hasFocus?.() === false || photosShowing() || composing || pointerHeld || draft
        || BUSY_STATES.has(state) || doc.querySelector?.('[data-conversation-busy="true"]')
        || editable(active) || active?.tagName === 'IFRAME'
        || doc.querySelector?.('iframe:hover, .nestor-ambient-visit:not([hidden])')
        || [...doc.querySelectorAll('dialog[open], [aria-modal="true"]:not([hidden])')].some(node => node.getClientRects().length > 0);
    };
    for (const event of ['pointermove', 'click', 'wheel', 'scroll', 'input', 'focusin', 'focusout', 'visibilitychange'])
      doc.addEventListener(event, touch, listen);
    doc.addEventListener('pointerdown', () => { pointerHeld = true; touch(); }, listen);
    for (const event of ['pointerup', 'pointercancel']) doc.addEventListener(event, () => { pointerHeld = false; touch(); }, listen);
    doc.addEventListener('compositionstart', () => { composing = true; touch(); }, listen);
    doc.addEventListener('compositionend', () => { composing = false; touch(); }, listen);
    root.addEventListener('blur', () => { pointerHeld = false; touch(); }, listen);

    const meter = createTokenMeter();
    let resolveReady, readySettled = false;
    const ready = new Promise(resolve => { resolveReady = resolve; });
    const finishReady = renderer => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(readyTimer);
      resolveReady(renderer);
    };
    let motion = null;
    const showRenderer = renderer => {
      dock.dataset.renderer = renderer;
      if (renderer !== 'face' && motion?.active) motion.stop();
      finishReady(renderer);
    };
    if (family) motion = root.AvatarMotion?.mount({ documentRef: doc,
      container: doc.getElementById('conversationCameraSettings'), face: () => face,
      available: () => dock.dataset.renderer === 'face' && mode !== 'cache'
        && !doc.querySelector?.('.nestor-idle-photos:not([hidden])') });
    // A slow 3D face must not hold Nestor's first words: the orb stands in meanwhile, and the
    // face still replaces it when it arrives (a phone often needs more than 7 s).
    const readyTimer = setTimeout(() => finishReady('orb'), 7000);

    function setMode(next, remember = true) {
      mode = next;
      if (next === 'cache' && motion?.active) motion.stop();
      dock.dataset.mode = next;
      doc.body.classList.toggle('avatar-docked', next !== 'cache');
      doc.body.dataset.avatarMode = next;
      dock.querySelectorAll('[data-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === next)));
      if (remember) saveMode(space, next);
      applyView();
    }
    function applyView() {
      // Personal content lives in the conversation's "Pages and images" zone,
      // so the scene presents it full screen exactly as in Famille. Closing
      // that content while it is presented returns to Nestor's full face.
      const pageActive = !!doc.querySelector?.('.page-presentation.is-active');
      if (pagePresented && !pageActive && view === 'montre') view = 'plein';
      pagePresented = pageActive;
      const scene = mode === 'scene';
      if (scene) { dock.dataset.view = view; doc.body.dataset.avatarView = view; }
      else { delete dock.dataset.view; delete doc.body.dataset.avatarView; }
      sceneBar.hidden = !scene || view === 'menu';
      returnFull.hidden = scene && view === 'plein' || photosShowing();
      sceneClose.hidden = view !== 'montre';
      sceneBar.querySelector('.avatar-scene-actions').hidden = !onSend && sceneClose.hidden;
      clock.hidden = !scene || view !== 'plein';
      // In the phone conversation, keep the return button beside the mic.
      // The full-screen presentation hides those controls, so keep its own exit reachable.
      const compact = family && (!scene || view === 'menu')
        && root.matchMedia?.('(max-width: 760px), (orientation: landscape) and (max-height: 500px) and (max-width: 860px)').matches;
      const controlsHost = compact && doc.querySelector?.('[data-family-conversation] .conversation-actions') || doc.body;
      if (returnFull.parentElement !== controlsHost) controlsHost.append(returnFull);
      // On a phone, the face sits beside the heading. A fixed bottom corner
      // would cover the composer and its Send button.
      const heading = scene && view === 'menu' && root.matchMedia?.('(max-width: 700px)').matches
        ? doc.querySelector?.('.conversation-heading') : null;
      const parent = heading || doc.body;
      if (dock.parentElement !== parent) parent.append(dock);
    }
    function sceneEvent(event) {
      if (event === 'show' || event === 'tap') touch();
      if (event === 'show') shown = true;
      if (['close', 'clear'].includes(event)) shown = false;
      view = nextView(view, event, shown);
      applyView();
    }
    function faceFull(event = 'return-full', focus = false) {
      if (photosShowing() || mode === 'scene' && view === 'plein') return false;
      view = nextView(view, event, shown); // Preserve the scene/content and every draft.
      if (mode !== 'scene') setMode(DEFAULT_MODE);
      else applyView();
      touch();
      if (focus) stage.focus({ preventScroll: true });
      return true;
    }
    returnFull.addEventListener('click', () => faceFull('return-full', true), { signal: controls.signal });
    doc.addEventListener('keydown', event => {
      touch();
      if (event.defaultPrevented || event.repeat || event.isComposing || composing || editable(event.target)
          || event.getModifierState?.('AltGraph') || !event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey
          || event.key.toLowerCase() !== 'n') return;
      if (faceFull('return-full', true)) event.preventDefault();
    }, { signal: controls.signal });
    const idleReturn = setInterval(() => {
      // Do not override an explicitly selected fixed size. Its button remains available.
      if (photosShowing()) { returnFull.hidden = true; touch(); return; }
      returnFull.hidden = mode === 'scene' && view === 'plein';
      if (mode !== 'scene' || view === 'plein' || protectedView()) { touch(); return; }
      if (nowMs() - lastActivity >= idleReturnMs) faceFull('idle-return');
    }, 1000);
    sceneClose.addEventListener('click', () => sceneEvent('close'));
    // The page's own composer sends it, so a typed line follows the same path as one typed
    // in the conversation (privacy choice, voice in progress, a failed send kept there).
    sceneBar.querySelector('.avatar-scene-input').addEventListener('submit', event => {
      event.preventDefault();
      const text = sceneInput.value.trim();
      if (text && onSend?.(text) !== false) sceneInput.value = '';
    });
    function showReply(text) {
      sceneReply.textContent = String(text || '').trim();
      sceneReply.hidden = !sceneReply.textContent;
    }
    dock.querySelector('.avatar-dock-bar').addEventListener('click', event => {
      const button = event.target.closest('[data-mode]');
      if (!button) return;
      setMode(button.dataset.mode);
    });
    stage.addEventListener('click', () => {
      if (mode === 'bulle') setMode('quart');
      // A tap on the full-screen face first wakes or resumes Nestor when he waits for it.
      else if (mode === 'scene' && !(view === 'plein' && onTap?.())) sceneEvent('tap');
    });
    const mirrorStatus = () => { sceneStatus.textContent = status?.textContent || ''; };
    const statusObserver = status && root.MutationObserver ? new root.MutationObserver(mirrorStatus) : null;
    statusObserver?.observe(status, { childList: true, characterData: true, subtree: true });
    mirrorStatus();
    setMode(mode, false);

    function presence() {
      const speech = sample?.speech?.() || null;
      const phase = phaseFor(state, { generating: meter.active(), hostBusy, asleep: !!sample?.asleep?.() });
      const level = phase === 'speaking' ? speech?.amplitude || 0 : phase === 'listening' ? sample?.input?.() || 0 : 0;
      return { phase, level, brightness: speech?.brightness || 0, tokenRate: meter.rate(), toolPulses };
    }
    let previousTick;
    const delays = [];
    function adaptFace(visible) {
      // Reuse the presence clock. Ignore isolated stalls and long gaps due to
      // sleep. Change density only once per mount, without rebuilding the dock.
      const active = visible && family && !useCloud && faceStatus === 'ready' && face && !motion?.active
        && (state === 'listening' || BUSY_STATES.has(state)) && face.getAttribute('level') !== 'mobile';
      const now = active ? nowMs() : undefined;
      const elapsed = now - previousTick;
      previousTick = now;
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 5000) {
        if (delays.length) delays.length = 0;
        return;
      }
      delays.push(elapsed >= 150);
      if (delays.length > 8) delays.shift();
      if (elapsed >= 150 && delays.filter(Boolean).length >= 6) face.setAttribute('level', 'mobile');
    }
    const tick = setInterval(() => {
      // Photos cover the scene without hiding the document. Do not sample audio or
      // mutate the concealed face/orb; the renderer's visibility observer pauses it.
      const visible = !doc.hidden && mode !== 'cache' && !photosShowing();
      adaptFace(visible);
      if (!visible) return;
      const value = presence();
      // The face keeps animating on its own; an identical host sample adds no signal.
      if (!useCloud && face && (!lastFacePresence || Object.keys(value).some(key => value[key] !== lastFacePresence[key]))) {
        face.presence = value; lastFacePresence = value;
      }
      if (orb.dataset.phase !== value.phase) orb.dataset.phase = value.phase;
      const level = Math.min(1, value.level * (value.phase === 'speaking' ? 8 : 10)).toFixed(3);
      if (lastOrbLevel !== level) { orb.style.setProperty('--avatar-level', level); lastOrbLevel = level; }
    }, 50);

    const onPresence = event => {
      const detail = event.detail || {};
      if (detail.state && detail.state !== state) {
        state = detail.state; touch();
        if (!['transcribing', 'waiting', 'thinking', 'preparing'].includes(state)) { hostBusy = false; meter.reset(); }
        if (state === 'speaking') releaseScene();
      }
      if (typeof detail.sample === 'object' && detail.sample) sample = detail.sample;
      if ('visual' in detail) setVisual(detail.visual);
    };
    const onActivity = event => {
      const detail = event.detail || {};
      if (detail.space && detail.space !== space) return;
      if (detail.kind === 'delta') { hostBusy = false; meter.add(detail.size || 0); }
      if (detail.kind === 'tools') toolPulses += Math.max(1, Math.min(3, detail.count || 1));
      if (detail.kind === 'host-busy') hostBusy = true;
      // A counting or addition picture (#131) stays until the next turn starts.
      if (detail.kind === 'turn') { pendingReceipt = null; recordedTurn = null; holdScene(null); showReply(''); }
      if (detail.kind === 'clear') showReply('');
      if (detail.kind === 'scene') holdScene(detail.scene || null);
      if (detail.kind === 'done') { recordedTurn = detail; sendReceipt(); }
      if (detail.kind === 'show' || detail.kind === 'clear') sceneEvent(detail.kind);
    };
    function holdScene(next) {
      clearTimeout(sceneTimer);
      heldScene = next;
      if (!next) return showScene(null);
      sceneTimer = setTimeout(releaseScene, SCENE_HOLD_MS);
    }
    function releaseScene() {
      clearTimeout(sceneTimer);
      if (!heldScene) return;
      const next = heldScene;
      heldScene = null;
      showScene(next);
    }
    function showScene(next) {
      root.dispatchEvent(new CustomEvent('persona-scene', { detail: { space, scene: next, caption: sceneCaption(next) } }));
    }
    const onSceneReceipt = event => {
      const detail = event.detail || {};
      if (detail.space !== space || !detail.receipt) return;
      pendingReceipt = detail.receipt;
      sendReceipt();
    };
    function sendReceipt() {
      const receipt = pendingReceipt, { sessionId, traceId } = recordedTurn || {};
      if (!receipt || !sessionId || !traceId) return;
      pendingReceipt = null;
      recordedTurn = null;
      if (!family) return;
      root.fetch?.('/api/family/math-receipts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, traceId, ...receipt }) }).catch(() => { /* a lost receipt never blocks the conversation */ });
    }
    root.addEventListener('persona-presence', onPresence);
    root.addEventListener('persona-activity', onActivity);
    root.addEventListener('persona-scene-receipt', onSceneReceipt);
    dock.style.setProperty('--avatar-tint', tint);

    function faceFailed() {
      if (disposed) return;
      face?.remove();
      face = null;
      faceStatus = 'failed';
      if (!useCloud) showRenderer('orb');
    }

    function mountFace() {
      faceStatus = 'loading';
      loadFace().then(ok => {
        if (disposed) return;
        if (useCloud) { faceStatus = 'idle'; return; }
        if (!ok) return faceFailed();
        const element = doc.createElement('llmx-face');
        element.setAttribute('tint', tint);
        // The portrait signals readiness after its first assembled frame.
        element.setAttribute('intro', 'off');
        // Density follows the device as the dock changes size.
        if (family && softwareRendering(doc)) element.setAttribute('level', 'mobile');
        else if (root.matchMedia?.('(pointer: coarse)').matches) element.setAttribute('level', 'balanced');
        element.addEventListener('llmx-face-ready', () => {
          faceStatus = 'ready';
          if (!useCloud) showRenderer('face');
        }, { once: true });
        element.addEventListener('llmx-face-error', faceFailed, { once: true });
        face = element;
        stage.append(element);
      }).catch(faceFailed);
    }

    function setVisual(visual) {
      const color = /^#[0-9a-f]{6}$/i.test(visual?.color || '') ? visual.color : DEFAULT_TINT;
      if (color !== tint) {
        tint = color;
        face?.setAttribute('tint', tint);
        dock.style.setProperty('--avatar-tint', tint);
      }
      const cloud = !family && visual?.style === 'cloud';
      if (cloud === useCloud && dock.dataset.renderer) return;
      useCloud = cloud;
      if (useCloud) showRenderer('cloud');
      else if (faceStatus === 'ready') showRenderer('face');
      else if (faceStatus === 'failed') showRenderer('orb');
      else {
        dock.dataset.renderer = 'orb';
        if (faceStatus === 'idle') mountFace();
      }
    }
    setVisual(null);

    const handle = {
      get mode() { return mode; },
      get view() { return mode === 'scene' ? view : null; },
      ready,
      setMode,
      setVisual,
      agentSwitcherHost: sceneBar.querySelector('.avatar-scene-agent-switch'),
      sceneBar,
      showTranscript() {
        if (mode === 'scene' && view !== 'menu') sceneEvent('tap');
      },
      hasDraft: () => Boolean(sceneInput.value.trim()),
      // Nestor's last reply, written under him while he fills the screen.
      reply: showReply,
      dispose() {
        if (disposed) return;
        disposed = true;
        motion?.dispose(); execution?.dispose();
        finishReady('orb');
        clearInterval(tick);
        clearInterval(clockTimer);
        clearInterval(idleReturn);
        controls.abort();
        clearTimeout(sceneTimer);
        root.removeEventListener('persona-presence', onPresence);
        root.removeEventListener('persona-activity', onActivity);
        root.removeEventListener('persona-scene-receipt', onSceneReceipt);
        root.removeEventListener('resize', applyView);
        root.removeEventListener('nestor-page-presentation', applyView);
        statusObserver?.disconnect();
        doc.body.classList.remove('avatar-docked');
        delete doc.body.dataset.avatarMode;
        delete doc.body.dataset.avatarView;
        dock.remove();
        returnFull.remove();
        sceneBar.remove();
        clock.remove();
        if (root.AvatarDock.current === handle) root.AvatarDock.current = null;
      }
    };
    root.AvatarDock.current = handle;
    root.addEventListener('resize', applyView);
    root.addEventListener('nestor-page-presentation', applyView);
    return handle;
  }

  // loadFace: the Math Lab card (#1270) asks for the GraphysX module even while the avatar is hidden.
  const api = { phaseFor, createTokenMeter, nextView, sceneCaption, clockText, DEFAULT_MODE, mount, MODES, MODULE_URL, loadFace, current: null };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AvatarDock = api;
})(typeof window === 'undefined' ? globalThis : window);
