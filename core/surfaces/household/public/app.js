(() => {
  'use strict';

  const app = document.getElementById('app');
  const toastNode = document.getElementById('toast');
  const state = {
    session: null,
    packs: [],
    history: [],
    learningVoice: null,
    micMuted: false,
    outputMuted: false,
    activeAudio: null,
    activeAudioUrl: null,
    activeSound: null
  };
  const esc = (value) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
  const readingVoiceKey = 'household.reading.voices.v1';
  const readingLanguageKey = 'household.reading.language.v1';
  let readingLanguage = 'auto';
  let readingVoices = {};
  try { readingLanguage = window.PersonaPresentation.profile({ language: localStorage.getItem(readingLanguageKey) }).language; } catch { /* Automatic mode when storage is unavailable. */ }
  try { readingVoices = window.PersonaPresentation.selections(JSON.parse(localStorage.getItem(readingVoiceKey) || '{}')); } catch { /* tab-only settings */ }
  function toast(message) {
    toastNode.textContent = message;
    toastNode.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => toastNode.classList.remove('show'), 3200);
  }

  async function api(url, options = {}) {
    const response = await fetch(url, { credentials: 'include', ...options, headers: { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) } });
    const text = await response.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
    if (!response.ok || body.status === 'error') {
      const error = new Error(body.message || `HTTP ${response.status}`);
      error.status = response.status;
      if (body.code) error.code = body.code;
      const retryAfterSeconds = Number(response.headers.get('Retry-After'));
      error.retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : null;
      throw error;
    }
    return body.data ?? body;
  }

  function setRuntime(ok, label) {
    const node = document.getElementById('runtimePill');
    if (!node) return;
    node.textContent = label;
    node.className = `runtime-pill ${ok === true ? 'ok' : ok === 'waiting' ? 'waiting' : 'down'}`;
  }

  function navActive() {
    const path = location.pathname;
    const family = path.startsWith('/panel') || path.startsWith('/kids') || path === '/lecture';
    const personal = path.startsWith('/dad') || path.startsWith('/voice-personas') || path.startsWith('/lecture/parents') || ['/voice', '/voice.html', '/voix'].includes(path);
    const workshop = document.getElementById('readingVoiceSettings');
    if (!workshop) return;
    workshop.hidden = !(path.startsWith('/kids') || path === '/lecture'); workshop.href = '/voice-lab?scope=' + (family ? 'reading' : 'personal');
  }

  function syncReadingPreferences() {
    try { readingLanguage = window.PersonaPresentation.profile({ language: localStorage.getItem(readingLanguageKey) }).language; } catch {}
    try { readingVoices = window.PersonaPresentation.selections(JSON.parse(localStorage.getItem(readingVoiceKey) || '{}')); } catch {}
    state.learningVoice?.setLanguage(readingLanguage);
  }
  window.addEventListener('storage', event => { if ([readingLanguageKey,readingVoiceKey].includes(event.key)) syncReadingPreferences(); });
  window.addEventListener('pageshow', event => { if (event.persisted) syncReadingPreferences(); });
  const readingWorkshopLink = document.getElementById('readingVoiceSettings');
  if (readingWorkshopLink) readingWorkshopLink.onclick = async event => {
    event.preventDefault();
    await window.AgentXVoiceWorkshop.open({ scope: 'reading', conversation: state.learningVoice?.conversation || null,
      selection: () => ({ language: readingLanguage, wakeWord: true, interruption: true }),
      onSaved: () => { stopPlayback(); syncReadingPreferences(); } });
  };

  function clock() {
    const node = document.getElementById('clock');
    if (node) node.textContent = new Intl.DateTimeFormat('en-CA', { hour: '2-digit', minute: '2-digit' }).format(new Date());
  }

  async function ensureSession(packId, scopeId = 'family', modeId = '', signal) {
    const privateLane = packId === 'personal_operator';
    if (state.session?.packId === packId && state.session.scopeId === scopeId && (!modeId || state.session.modeId === modeId)) return state.session;
    const data = await api(`/api/voice-personas/${privateLane ? 'private/' : ''}sessions`, {
      method: 'POST',
      signal,
      // Kids Room and Lecture are Nestor too: the conversation carries his personality, so its
      // voice (including the instance's voice for him) is the one these pages read with.
      body: JSON.stringify({ packId, scopeId, modeId, personaId: 'nestor', language: readingLanguage })
    });
    signal?.throwIfAborted();
    state.session = data.session;
    state.history = [];
    return state.session;
  }

  // One question at a time on the Kids Room and Reader pages: a second send while
  // Nestor answers would be refused (409) and the first answer would overwrite it.
  let asking = false;
  async function oneAtATime(formId, work) {
    if (asking) return;
    asking = true;
    const button = document.querySelector(`#${formId} button.primary`);
    if (button) button.disabled = true;
    try { return await work(); } finally { asking = false; if (button) button.disabled = false; }
  }

  async function turn(packId, text, channel = 'text', options = {}) {
    const language = readingLanguage;
    const privateLane = packId === 'personal_operator';
    const scopeId = options.scopeId || (privateLane ? 'personal' : 'family');
    const session = await ensureSession(packId, scopeId, options.modeId || '', options.signal);
    const data = await api(`/api/voice-personas/${privateLane ? 'private/' : ''}sessions/${encodeURIComponent(session.sessionId)}/turns/text`, {
      method: 'POST',
      signal: options.signal,
      body: JSON.stringify({ text, channel, language, turnId: crypto.randomUUID(), soundPlayback: true, ...(options.kidsRoom && { kidsRoom: options.kidsRoom }) })
    });
    options.signal?.throwIfAborted();
    const reply = data.reply?.text || '';
    if (data.session) state.session = data.session;
    state.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    state.history = state.history.slice(-8);
    return { reply, data, language: data.reply?.language || window.NestorSpeech.replySpeechLanguage(reply, window.NestorSpeech.turnSpeechLanguage(text, '', language, session.defaultLanguage)) };
  }

  function voiceBar(prefix) {
    return `<div class="voice-bar" aria-label="Voice privacy controls"><span id="${prefix}VoiceState" class="voice-state" data-state="checking" role="status" aria-live="polite">Microphone off · enable voice to start</span><div class="voice-toggles"><button id="${prefix}MicToggle" class="compact" type="button" aria-pressed="false">Mic on</button><button id="${prefix}SoundToggle" class="compact" type="button" aria-pressed="false">Sound on</button></div></div>`;
  }

  function setVoiceStatus(prefix, status, label) {
    const node = document.getElementById(`${prefix}VoiceState`);
    if (!node) return;
    node.dataset.state = status;
    node.textContent = label;
  }

  function stopPlayback() {
    state.speech?.cancel();
    state.browserSpeech?.abort();
    if (state.activeAudio) {
      state.activeAudio.pause();
      state.activeAudio.removeAttribute('src');
      state.activeAudio.load();
      state.activeAudio = null;
    }
    if (state.activeSound) {
      state.activeSound.pause();
      state.activeSound = null;
    }
    if (state.activeAudioUrl) {
      URL.revokeObjectURL(state.activeAudioUrl);
      state.activeAudioUrl = null;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }

  // Legacy clips use their own audio element; wait for it before the next clip.
  // Speech now resolves after its final scheduled audio node has ended. Previously it would
  // talk over the answer. Wait for whichever voice path is live to finish, with
  // a ceiling so a stalled synthesiser never swallows the sound.
  function whenSpeechEnds(timeoutMs = 25000) {
    return new Promise((resolve) => {
      const audio = state.activeAudio;
      if (audio) {
        const done = () => resolve();
        audio.addEventListener('ended', done, { once: true });
        audio.addEventListener('error', done, { once: true });
        setTimeout(done, timeoutMs);
        return;
      }
      if ('speechSynthesis' in window && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
        const startedAt = Date.now();
        const timer = setInterval(() => {
          const finished = !window.speechSynthesis.speaking && !window.speechSynthesis.pending;
          if (finished || Date.now() - startedAt > timeoutMs) {
            clearInterval(timer);
            resolve();
          }
        }, 150);
        return;
      }
      resolve();
    });
  }

  // Support optional catalog gains. The reviewed household pack is normalized
  // in its files and plays at unity gain, including without a Web Audio graph.
  let soundGainContext = null;
  function amplify(audio, gain) {
    if (!(gain > 1)) return;
    try {
      soundGainContext = soundGainContext || new (window.AudioContext || window.webkitAudioContext)();
      if (soundGainContext.state === 'suspended') soundGainContext.resume();
      const node = soundGainContext.createGain();
      node.gain.value = gain;
      soundGainContext.createMediaElementSource(audio).connect(node).connect(soundGainContext.destination);
    } catch (_error) { /* unamplified playback is still playback */ }
  }

  // The clip the turn selected: a real recording served from the extension's own
  // static assets, never a URL the model produced.
  async function playSound(sound, { afterSpeech = true } = {}) {
    if (!sound || !sound.url || state.outputMuted) return false;
    if (afterSpeech) await whenSpeechEnds();
    if (state.outputMuted) return false;
    if (state.activeSound) state.activeSound.pause();
    const audio = new Audio(sound.url);
    amplify(audio, sound.gain);
    state.activeSound = audio;
    // After an answer a clip is punctuation, so a long field recording is cut
    // short; a tap on the sound wall asked for the whole thing and gets it.
    const cutoff = afterSpeech ? setTimeout(() => {
      if (state.activeSound === audio) { audio.pause(); state.activeSound = null; }
    }, 9000) : null;
    audio.addEventListener('ended', () => {
      if (cutoff) clearTimeout(cutoff);
      if (state.activeSound === audio) state.activeSound = null;
    }, { once: true });
    try {
      await audio.play();
      return true;
    } catch (_error) {
      if (state.activeSound === audio) state.activeSound = null;
      return false;
    }
  }

  // A sound is a reward, not a surprise: the chip stays on screen so the child
  // can play it again without asking again.
  function showSoundChip(node, sound) {
    if (!node) return;
    node.querySelectorAll('[data-sound-chip]').forEach((chip) => chip.remove());
    if (!sound || !sound.url) return;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'sound-chip';
    chip.dataset.soundChip = sound.id;
    chip.innerHTML = `<span aria-hidden="true">${esc(sound.emoji)}</span><span>${esc(`Hear ${sound.label.en} again`)}</span>`;
    chip.addEventListener('click', () => playSound(sound, { afterSpeech: false }));
    node.appendChild(chip);
  }

  function browserSpeak(text, profile) {
    if (!text || state.outputMuted || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(profile.language === 'fr' ? window.NestorSpeech.frenchSynthesisText(text) : text);
    utterance.lang = profile.locale;
    const voice = window.NestorSpeech.pickBrowserVoice(window.speechSynthesis.getVoices(), profile);
    if (voice) utterance.voice = voice;
    window.speechSynthesis.speak(utterance);
  }

  // The browser's explicit choice controls the turn and its playback together.
  function replyLanguage(result) { return result.language; }

  // Kids Room and Lecture speak through the voice ladder the conversations use
  // (PersonaPresentation.speechChoices): the reading voice chosen on this
  // browser, then the conversation's personality voice (Nestor, with the
  // instance's voice for him), then that personality's catalog voice.
  async function speechResponse(text, profile, signal, after = null, override = null) {
    state.voiceLadder ||= window.AgentXSpeechLadder.createSpeechLadder({
      async request({ text, language, choice }, signal) {
        return fetch('/api/voix/synthesize/stream', {
          method: 'POST', signal, credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, language, tts_provider: choice.provider,
            voice: choice.voice || '', native_defaults: choice.native_defaults === true }),
        });
      }, deviceVoice: () => Boolean(window.speechSynthesis),
      unavailable: 'Speech is unavailable. The complete answer stays on screen.',
    });
    const choices = override ? [override]
      : window.PersonaPresentation.speechChoices(state.session?.persona, profile.language, { selections: readingVoices });
    const response = await state.voiceLadder.speak({ text, language: profile.language, choices, after }, signal);
    if (response.browserSpeech) toast('Local voice unavailable · using this browser’s voice');
    return response;
  }

  async function speak(text, languageHint = readingLanguage, override = null) {
    text = window.NestorSpeech.speechText(text, { readAloud: true });
    if (!text || state.outputMuted) return;
    const profile = window.NestorSpeech.speechProfile(text, languageHint);
    stopPlayback();
    if (!override && state.learningVoice?.conversation.audio) {
      if (await state.learningVoice.read({ text, language: profile.language }) === false) toast('Reading stopped or unavailable. The complete text stays on screen.');
      return;
    }
    try {
      if (!window.VoixAudio) throw new Error('Local speech player unavailable');
      state.speech ||= new window.VoixAudio.Speech({ retryUnplayed: true, playBrowser: window.AgentXVoice?.speakWithBrowser });
      await state.speech.speak((signal, segment, after) => speechResponse(segment ?? text, profile, signal, after, override),
        { segments: window.NestorSpeech.splitSpeechText(text) });
    } catch (error) { if (error.name !== 'AbortError') toast(error.message); }
  }

  async function transcribe(blob, language = readingLanguage, signal) {
    const form = new FormData();
    form.append('file', blob, 'household.webm');
    form.append('language', window.NestorSpeech.transcriptionLanguage(language));
    const response = await fetch('/api/voix/transcribe', { method: 'POST', credentials: 'include', body: form, signal });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message || 'Transcription failed');
    const result = body.data || body;
    return typeof result === 'object' ? result : { text: String(result || '') };
  }

  function bindLearningVoice(button, onText, prefix) {
    if (!button || !window.HouseholdLearningVoice) return;
    state.learningVoice = window.HouseholdLearningVoice.mount({ button, wakeWord: prefix !== 'persona',
      micToggle: document.getElementById(`${prefix}MicToggle`), soundToggle: document.getElementById(`${prefix}SoundToggle`),
      status: document.getElementById(`${prefix}VoiceState`),
      language: () => readingLanguage, muted: () => state.outputMuted,
      setMuted: value => { state.outputMuted = value; }, stopPlayback,
      transcribe, turn: onText,
      synthesize: (reply, signal) => speechResponse(reply.text, window.NestorSpeech.speechProfile(reply.text, reply.language), signal, reply.after),
    });
  }

  function showLearningReply(node, result) {
    node.textContent = result.reply;
    if (!result.data.display?.length) return;
    if (!window.DisplayBoard) {
      node.textContent = [result.reply, ...result.data.display.filter(block => !['secret', 'image', 'scene'].includes(block.kind)).map(block => block.body)].filter(Boolean).join('\n\n');
      return;
    }
    const panel = document.createElement('section');
    node.append(panel);
    window.DisplayBoard.create(panel, { space: 'family' }).restore(result.data.display);
  }

  async function loadPanel() {
    await window.mountConversation({ app, api, esc, space: 'family' });
    app.insertAdjacentHTML('beforeend', `<section class="ecosystem-primary household-spaces" aria-label="Family activities"><a class="ecosystem-primary-link" href="/kids"><span class="ecosystem-primary-index">01</span><span><small>Kids</small><strong>Learn & pitch in</strong><span>Activities and household responsibilities.</span></span></a><a class="ecosystem-primary-link" href="/lecture"><span class="ecosystem-primary-index">02</span><span><small>Reading</small><strong>Read together</strong><span>Explore a text with Nestor.</span></span></a></section>`);
  }

  async function loadMemories() {
    app.innerHTML = `<section class="home-heading ax-head"><h1 class="ax-head__title">My memories.</h1><div class="ax-head__meta"><p class="ax-head__eyebrow">Super Dad · private</p><p class="ax-head__sub">The facts, preferences and decisions you ask your agent to remember.</p></div></section><section class="memory-page"><details id="selectedNotes"></details><details id="memoryEvidence" hidden></details><details><summary>Earlier memories</summary><p>Notes kept in the Household notebook remain available here.</p><button id="legacyNotesLoad" type="button">View older notes</button><div id="legacyNotesList"></div></details></section>`;
    window.mountPersonalNotes({ host: document.getElementById('selectedNotes'), evidence: document.getElementById('memoryEvidence'), api, esc });
    document.getElementById('selectedNotes').open = true;
    document.getElementById('legacyNotesLoad').onclick = async () => {
      const host = document.getElementById('legacyNotesList'); host.textContent = 'Loading…';
      try {
        const result = await api('/api/voice-personas/memory/search', { method: 'POST', body: JSON.stringify({ packId: 'personal_operator', scopeId: 'personal', query: '' }) });
        host.innerHTML = result.memory.results.map(note => `<article class="personal-note"><p>${esc(note.text)}</p><small>Old notebook · ${esc(note.topic)}</small></article>`).join('') || '<p>No older notes.</p>';
      } catch { host.textContent = 'Older notes are unavailable right now.'; }
    };
    setRuntime(true, 'page ready');
  }

  // Ma journée lives in dad-day.js; it borrows the shared helpers.
  async function loadDad() {
    return window.HouseholdDadDay.load({ app, api, esc, toast, setRuntime, speak, clock });
  }

  // How Nestor helps: each tool opens the conversation in a pack mode whose
  // instruction changes his behaviour (packs.js, kidx_nestor). The page speaks
  // French; the mode names and a few short labels stay in English as practice,
  // each beside a French line that says what it does.
  const KID_MODES = [
    ['family', '💬', 'Answer me', 'Une réponse courte et claire.', 'Qu’est-ce que tu veux savoir ?'],
    ['learn', '🧠', 'Explain it', 'Un exemple, puis une question pour vérifier.', 'Qu’est-ce que tu veux comprendre ?'],
    ['steps', '🪜', 'Step by step', 'Une petite étape sûre à la fois.', 'Qu’est-ce que tu veux commencer ?'],
    ['practice', '🎯', 'Quiz me', 'Une question à la fois.', 'Qu’est-ce que tu veux pratiquer ?'],
    ['mission', '🏠', 'My task', 'De l’aide pour une tâche donnée par Papa.', 'Pour quelle tâche veux-tu de l’aide ?']
  ];

  function kidsTemplate() {
    // A line of small tools above the board: the voice switch, then one tool per way of helping.
    const [, icon, label, hint] = KID_MODES[0];
    const tools = KID_MODES.map(([id, face, name, line], index) => `<button class="kid-tool" type="button" data-kid-mode="${id}" aria-pressed="${index ? 'false' : 'true'}" aria-label="${name} : ${line}"><span aria-hidden="true">${face}</span><span class="kid-tool-tip" aria-hidden="true"><strong>${name}</strong>${line}</span></button>`).join('');
    // The pop-up where Nestor answers: opened by a tool, or by itself for a spoken turn.
    const help = `<dialog id="kidHelp" class="kid-help" aria-labelledby="kidHelpTitle"><header class="kid-help-head"><span id="kidHelpIcon" aria-hidden="true">${icon}</span><div><h2 id="kidHelpTitle">${label}</h2><p id="kidHelpHint">${hint}</p></div><button id="kidHelpClose" class="compact" type="button" aria-label="Fermer">✕</button></header>${voiceBar('kid')}<div id="kidHelpReply" class="reader-reply small" role="status" aria-live="polite">Je peux t’aider à réfléchir et à apprendre.</div><form id="kidHelpForm" class="reader-controls"><input id="kidHelpInput" maxlength="300" autocomplete="off" placeholder="Écris ou parle à Nestor…" aria-label="Demande de l’aide à Nestor"><button class="primary">Ask</button></form></dialog>`;
    return `<section class="kids-room"><div class="kids-shell"><header class="kids-header ax-head"><h1 class="ax-head__title">Une chose à la fois.</h1><div class="ax-head__meta"><p class="ax-head__eyebrow">Kids Room</p><p class="ax-head__sub">Coche ce que tu as fait. Papa approuve chaque case.</p></div></header><div class="kid-tools" role="toolbar" aria-label="Nestor"><button id="kidHelpMic" class="mic" type="button" aria-label="Enable voice">Enable voice</button>${tools}${help}</div><div id="kidsEmpty" class="kids-welcome" hidden><div class="ax-head ax-head--section"><h2 class="ax-head__title">Tu peux poser tes questions.</h2><div class="ax-head__meta"><p class="ax-head__eyebrow">Prêt tout de suite</p><p class="ax-head__sub">Nestor répond sans profil. Les tâches apparaissent ici quand Papa ajoute un enfant.</p></div></div><a class="button" href="/dad/family">Papa : ajouter des profils et des tâches</a></div><section id="kidBoard" class="kid-board" aria-label="Les enfants et leurs tâches" hidden></section></div></section>`;
  }

  async function loadKids() {
    app.innerHTML = kidsTemplate();
    let board = null;
    let activeKidMode = 'family';
    const pop = document.getElementById('kidHelp'), tools = [...document.querySelectorAll('[data-kid-mode]')];
    let popTimer = 0, openedByVoice = false;
    // A tool opens the pop-up to stay. A spoken turn opens it by itself, and it
    // then leaves the board clear once the answer has had time to be read.
    function openHelp(byVoice = false) {
      clearTimeout(popTimer);
      if (!pop.open) { pop.show(); openedByVoice = byVoice; } else if (!byVoice) openedByVoice = false;
    }
    function selectKidMode(modeId) {
      const mode = KID_MODES.find(([id]) => id === modeId);
      // The same tool keeps its conversation; while Nestor answers, the mode stays where it was.
      if (!mode || asking || modeId === activeKidMode) return;
      activeKidMode = modeId;
      state.session = null;
      state.history = [];
      stopPlayback();
      tools.forEach(tool => tool.setAttribute('aria-pressed', String(tool.dataset.kidMode === modeId)));
      document.getElementById('kidHelpIcon').textContent = mode[1];
      document.getElementById('kidHelpTitle').textContent = mode[2];
      document.getElementById('kidHelpHint').textContent = mode[3];
      document.getElementById('kidHelpReply').textContent = mode[4];
    }
    const empty = document.getElementById('kidsEmpty');
    try {
      const { profiles } = await api('/api/family/profiles');
      empty.hidden = profiles.length > 0;
      if (profiles.length) {
        const host = document.getElementById('kidBoard');
        board = window.KidsBoard.mount({ host, api, esc, toast, profiles, frequency: chore => window.FamilyFrequency.kidLabel(chore, 'fr') });
        host.hidden = false;
        await board.ready;
        setRuntime(board.available(), board.available() ? 'kids room ready' : 'kids room unavailable');
      } else setRuntime(true, 'safe chat ready');
    } catch (error) {
      empty.hidden = false;
      empty.innerHTML = `<div class="ax-head ax-head--section"><h2 class="ax-head__title">L’aide reste disponible.</h2><div class="ax-head__meta"><p class="ax-head__eyebrow">Profils indisponibles</p><p class="ax-head__sub">${esc(error.message)}</p></div></div>`;
      setRuntime(false, 'profiles unavailable · safe chat ready');
    }
    function askForHelp(text, channel = 'text', signal) { return oneAtATime('kidHelpForm', () => helpTurn(text, channel, signal)); }
    async function helpTurn(text, channel, signal) {
      const reply = document.getElementById('kidHelpReply');
      openHelp(channel === 'voice');
      reply.textContent = 'Je réfléchis…';
      // Nobody picks a child on this page, so "My task" names each child's next chore.
      const chores = activeKidMode === 'mission' ? board?.missions() || [] : [];
      const context = chores.length ? `Responsabilité${chores.length > 1 ? 's' : ''} gérée${chores.length > 1 ? 's' : ''} par le parent dans Kids Room : ${chores.join(' ; ')}. ` : '';
      try {
        // The child's own words go beside the text, so Core can check a chore said to be finished.
        const result = await turn('kidx_nestor', `${context}${text}`, channel, { modeId: activeKidMode, signal, kidsRoom: { said: text } });
        // Core answered from a check-in receipt: the card ticks without a touch.
        if (window.KidsBoard.checkedIn(result.data.tools)) void board?.refresh();
        showLearningReply(reply, result);
        const language = replyLanguage(result);
        showSoundChip(reply, result.data.sound);
        if (signal) return { text: result.reply, language, sound: result.data.sound };
        await speak(result.reply, language);
        await playSound(result.data.sound);
      } catch (error) { if (error.name !== 'AbortError') reply.textContent = `On réessaie ? ${error.message}`; if (signal) throw error; }
      finally { if (openedByVoice) popTimer = setTimeout(() => { if (openedByVoice) pop.close(); }, 20000); }
    }
    document.getElementById('kidHelpForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = document.getElementById('kidHelpInput');
      const text = input.value.trim();
      if (!text || asking) return;
      const accepted = await state.learningVoice?.typed(text);
      if (accepted === false) return;
      input.value = '';
      if (accepted == null) await askForHelp(text);
    });
    tools.forEach(tool => tool.addEventListener('click', () => { selectKidMode(tool.dataset.kidMode); openHelp(); }));
    document.getElementById('kidHelpClose').addEventListener('click', () => pop.close());
    // A touch or a key inside means somebody is reading or typing: the pop-up stays.
    ['pointerdown', 'keydown'].forEach(type => pop.addEventListener(type, () => { openedByVoice = false; clearTimeout(popTimer); }));
    bindLearningVoice(document.getElementById('kidHelpMic'), (text, signal) => askForHelp(text, 'voice', signal), 'kid');
    // "Ask Nestor about a plant" from Ma jungle arrives as ?ask=.
    const ask = new URLSearchParams(location.search).get('ask');
    if (ask) { selectKidMode('learn'); document.getElementById('kidHelpInput').value = ask.slice(0, 300); openHelp(); }
  }

  async function loadShopping() {
    app.innerHTML = '<section class="home-heading ax-head"><h1 class="ax-head__title">Shopping list.</h1><div class="ax-head__meta"><p class="ax-head__eyebrow">Family</p><p class="ax-head__sub">Add what the house is missing. Nestor writes on the same list when you ask.</p></div></section><section id="familyShopping" class="card household-shared-list"></section>';
    window.HouseholdShopping.mount({ host: document.getElementById('familyShopping'), api, esc, standalone: true });
    setRuntime(true, 'list ready');
  }

  function kidSoundsTemplate() {
    return `<section class="kids-room"><div class="kids-shell"><header class="kids-header ax-head"><h1 class="ax-head__title">Tap an animal to hear it</h1><div class="ax-head__meta"><p class="ax-head__eyebrow">Sound wall · animals and imagination</p><p class="ax-head__sub">Discover animal calls and a T-Rex sound effect! Imitations and sound effects are marked. Nestor plays the same sounds when you ask for them.</p></div><div class="ax-head__actions"><a class="button" href="/kids">← Back</a></div></header><div id="kidSoundWall" class="sound-wall" role="group" aria-label="Animal sounds"></div><div id="kidSoundsEmpty" class="empty" hidden>No sounds are installed yet.</div><p class="muted sound-credits"><a href="/assets/household/sounds/CREDITS.md" target="_blank" rel="noopener">Sound sources, authors and licenses</a></p></div></section>`;
  }

  // The wall plays from the same catalog the turn selects from, so a tap can
  // never produce a clip Nestor would not have chosen itself.
  async function loadKidSounds() {
    app.innerHTML = kidSoundsTemplate();
    const wall = document.getElementById('kidSoundWall');
    try {
      const catalog = await api('/api/voice-personas/sounds');
      const byId = new Map(catalog.sounds.map((sound) => [sound.id, sound]));
      const labelOf = (sound) => sound.label.en.replace(/^(?:a|an|the)\s+/i, '');
      const alphabet = new Intl.Collator('en', { sensitivity: 'base', ignorePunctuation: true });
      const sortedSounds = [...catalog.sounds].sort((a, b) => alphabet.compare(labelOf(a), labelOf(b)));
      wall.innerHTML = sortedSounds.map((sound) => `<button type="button" class="sound-tile" data-sound-id="${esc(sound.id)}"><span aria-hidden="true">${esc(sound.emoji)}</span><small>${esc(labelOf(sound))}</small></button>`).join('');
      wall.addEventListener('click', (event) => {
        const tile = event.target.closest('[data-sound-id]');
        if (tile) playSound(byId.get(tile.dataset.soundId), { afterSpeech: false });
      });
      document.getElementById('kidSoundsEmpty').hidden = Boolean(catalog.sounds.length);
      setRuntime(true, `${catalog.sounds.length} sounds ready`);
    } catch (error) {
      document.getElementById('kidSoundsEmpty').hidden = false;
      setRuntime(false, 'sounds unavailable');
    }
  }

  function readerTemplate() {
    return `<section class="reader"><div class="reader-shell"><div class="reader-face" aria-hidden="true">☺</div><p class="eyebrow">KidX Reader · Nestor</p><h1>Which word do you want to understand?</h1>${voiceBar('reader')}<div id="readerReply" class="reader-reply" role="status" aria-live="polite">Enable voice, say Hey/Eille/Oh/Ah/Yo Nestor, or type your word.</div><p id="readerHeard" class="muted reader-heard" aria-live="polite"></p><form id="readerForm" class="reader-controls"><button id="readerMic" class="mic" type="button" aria-label="Enable voice">Enable voice</button><input id="readerInput" maxlength="180" autocomplete="off" placeholder="type your word or sentence…" aria-label="Word or phrase"><button class="primary">Ask</button></form><div class="row" style="justify-content:center;margin-top:1rem"><button id="readerReplay" type="button" disabled>Hear again</button><a class="button" href="/panel">Home</a></div></div></section>`;
  }

  async function loadReader() {
    app.innerHTML = readerTemplate();
    setRuntime(true, 'reader ready');
    let lastReply = '';
    let lastLanguage = readingLanguage;
    function ask(text, channel = 'text', signal) { return oneAtATime('readerForm', () => readerTurn(text, channel, signal)); }
    async function readerTurn(text, channel, signal) {
      const reply = document.getElementById('readerReply');
      const heard = document.getElementById('readerHeard');
      // Always show what reached Nestor so a parent can tell a hearing problem from a thinking problem.
      heard.textContent = channel === 'voice' ? `Heard: “${text}”` : `You typed: “${text}”`;
      reply.textContent = 'Thinking…';
      try {
        const result = await turn('kidx_reader', text, channel, { signal });
        lastReply = result.data.display?.length
          ? result.data.display.filter(block => !['secret', 'image', 'scene'].includes(block.kind)).map(block => block.body).join('\n\n') || result.reply
          : result.reply;
        lastLanguage = result.language;
        showLearningReply(reply, result);
        document.getElementById('readerReplay').disabled = false;
        showSoundChip(reply, result.data.sound);
        if (signal) return { text: result.reply, language: lastLanguage, sound: result.data.sound };
        await speak(result.reply, lastLanguage);
        await playSound(result.data.sound);
      } catch (error) { if (error.name !== 'AbortError') reply.textContent = `Try again? ${error.message}`; if (signal) throw error; }
    }
    document.getElementById('readerForm').addEventListener('submit', async (event) => { event.preventDefault(); const input = document.getElementById('readerInput'); const text = input.value.trim(); if (!text || asking) return; const accepted = await state.learningVoice?.typed(text); if (accepted === false) return; input.value = ''; if (accepted == null) await ask(text); });
    document.getElementById('readerReplay').addEventListener('click', () => speak(lastReply, lastLanguage));
    bindLearningVoice(document.getElementById('readerMic'), (text, signal) => ask(text, 'voice', signal), 'reader');
  }

  async function loadParents() {
    return window.HouseholdParents.load({ app, api, esc, setRuntime, toast });
  }

  async function loadPersonas() {
    app.innerHTML = `<section class="hero"><div class="hero-copy"><p class="eyebrow">Private extension</p><h1>Voice personas.</h1><p class="lede">Versioned household roles with scoped memory, bounded audit previews and deterministic child-safety escalation.</p></div><aside class="hero-copy hero-status"><span id="personaSession" class="pill">no session</span><span class="muted">Mongo-owned private state</span></aside></section><section class="toolbar"><label><span>Persona</span><select id="pack"></select></label><label><span>Mode</span><select id="mode"></select></label><label><span>Scope</span><input id="scope" value="personal"></label><button id="newSession" class="primary">New session</button></section><section class="two-col"><article class="card full chat">${voiceBar('persona')}<div id="personaTranscript" class="transcript"><div class="message system">Choose a persona and start a session.</div></div><form id="personaForm" class="composer"><button id="personaMic" class="mic" type="button" data-stop-label="■ Stop" aria-label="Record voice">● Talk</button><input id="personaInput" placeholder="Type a turn…"><button class="primary">Send</button></form></article><aside class="side"><article class="card full"><h2>Scoped memory</h2><form id="memoryForm" class="stack"><input id="memoryTopic" value="general" placeholder="topic"><textarea id="memoryText" placeholder="Save a private fact…"></textarea><button>Save memory</button></form><form id="memorySearch" class="row" style="margin-top:.7rem"><input id="memoryQuery" placeholder="Search memory"><button>Find</button></form><div id="memoryResults" class="stack"></div></article><article class="card full"><h2>Recent audit</h2><p id="personaHistoryPolicy" class="muted"></p><div id="personaAudit" class="stack"></div></article></aside></section>`;
    const packData = await api('/api/voice-personas/packs');
    state.packs = packData.packs;
    const packSelect = document.getElementById('pack');
    packSelect.innerHTML = state.packs.map((pack) => `<option value="${esc(pack.id)}">${esc(pack.name)}</option>`).join('');
    function renderModes() {
      const pack = state.packs.find((item) => item.id === packSelect.value);
      document.getElementById('mode').innerHTML = pack.modes.map((mode) => `<option value="${esc(mode.id)}">${esc(mode.label)}</option>`).join('');
      document.getElementById('scope').value = pack.defaultScopeId;
      document.getElementById('personaHistoryPolicy').textContent = `Conversation context: up to ${pack.history.maximumMessages} recent messages, with their full text.`;
    }
    renderModes(); packSelect.addEventListener('change', renderModes);
    async function create() {
      state.session = null; state.history = [];
      await ensureSession(packSelect.value, document.getElementById('scope').value, document.getElementById('mode').value);
      document.getElementById('personaSession').textContent = `${state.session.packId} · ${state.session.sessionId.slice(0,8)}`;
      document.getElementById('personaTranscript').innerHTML = '<div class="message system">Session ready.</div>';
      await refreshAudit();
    }
    async function send(text, channel = 'text', signal) {
      if (!state.session) await create();
      const transcript = document.getElementById('personaTranscript');
      transcript.insertAdjacentHTML('beforeend', `<div class="message user">${esc(text)}</div><div class="message assistant pending">Thinking…</div>`);
      const pending = transcript.querySelector('.pending:last-child');
      let result;
      try { result = await turn(packSelect.value, text, channel, { scopeId: document.getElementById('scope').value, modeId: document.getElementById('mode').value, signal }); pending.textContent = result.reply; }
      catch (error) { pending.textContent = error.message; if (signal) throw error; }
      await refreshAudit(); transcript.scrollTop = transcript.scrollHeight;
      if (result) return { text: result.reply, language: result.language, sound: result.data.sound };
    }
    async function refreshAudit() {
      const query = new URLSearchParams({ packId: packSelect.value, scopeId: document.getElementById('scope').value, limit: '8' });
      const data = await api(`/api/voice-personas/audit/recent?${query}`);
      document.getElementById('personaAudit').innerHTML = data.audit.length ? data.audit.map((row) => `<div class="audit"><strong>${esc(row.inputText)}</strong><small>${esc(row.replyText)} · ${esc(row.model || 'deterministic')}</small></div>`).join('') : '<div class="empty">No turns.</div>';
    }
    document.getElementById('newSession').addEventListener('click', create);
    document.getElementById('personaForm').addEventListener('submit', async (event) => { event.preventDefault(); const input = document.getElementById('personaInput'); const text = input.value.trim(); if (!text) return; input.value = ''; await send(text); });
    bindLearningVoice(document.getElementById('personaMic'), (text, signal) => send(text, 'voice', signal), 'persona');
    document.getElementById('memoryForm').addEventListener('submit', async (event) => { event.preventDefault(); try { await api('/api/voice-personas/memory', { method: 'POST', body: JSON.stringify({ packId: packSelect.value, scopeId: document.getElementById('scope').value, topic: document.getElementById('memoryTopic').value, text: document.getElementById('memoryText').value }) }); document.getElementById('memoryText').value = ''; toast('Memory saved'); } catch (error) { toast(error.message); } });
    document.getElementById('memorySearch').addEventListener('submit', async (event) => { event.preventDefault(); try { const data = await api('/api/voice-personas/memory/search', { method: 'POST', body: JSON.stringify({ packId: packSelect.value, scopeId: document.getElementById('scope').value, query: document.getElementById('memoryQuery').value }) }); document.getElementById('memoryResults').innerHTML = data.memory.results.map((row) => `<div class="memory"><strong>${esc(row.topic)}</strong><div>${esc(row.text)}</div></div>`).join('') || '<div class="empty">No matches.</div>'; } catch (error) { toast(error.message); } });
    setRuntime(true, 'personas ready');
  }

  async function start() {
    const pathname = location.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== location.pathname) history.replaceState(history.state, '', pathname + location.search + location.hash);
    navActive(); app.innerHTML = '<div class="empty" role="status">Loading…</div>';
    try {
      if (location.pathname === '/panel') return await loadPanel();
      if (location.pathname === '/panel/shopping') return await loadShopping();
      if (['/dad/memories', '/voice-personas', '/voice-personas.html'].includes(location.pathname)) return await loadMemories();
      if (location.pathname === '/dad/family') return await loadParents();
      if (location.pathname === '/dad/family/plants') return await window.HouseholdPlants.mount({ app, api, esc, toast });
      if (location.pathname === '/dad/day') return await loadDad();
      if (location.pathname === '/dad/history') return await window.mountPersonalHistory({ app, api, esc });
      if (location.pathname === '/dad/people') return await window.mountPeople({ app, api, esc });
      if (location.pathname === '/dad') return await window.mountConversation({ app, api, esc, space: 'personal', autoStart: !window.AgentXStationVoice });
      if (location.pathname === '/kids/sounds') return await loadKidSounds();
      if (location.pathname === '/kids/plants') return await window.KidsPlants.mount({ app, api, esc, toast, speak, stopPlayback, setRuntime });
      if (location.pathname.startsWith('/kids')) return await loadKids();
      if (location.pathname === '/lecture') return await loadReader();
      if (location.pathname.startsWith('/lecture/parents')) return await loadParents();
      if (location.pathname === '/voice-lab/personas') { await loadPersonas(); app.insertAdjacentHTML('afterbegin', '<nav class="conversation-toolbar"><a href="/voice-lab">Atelier vocal</a><a href="/voice-lab/devices">Appareils</a></nav>'); return; }
      if (['/voice', '/voice.html', '/voix'].includes(location.pathname)) return await window.mountConversation({ app, api, esc });
      if (location.pathname === '/voice-lab') return await window.AgentXVoiceWorkshop.mount({ host: app, scope: new URLSearchParams(location.search).get('scope'), tab: new URLSearchParams(location.search).get('tab'), api });
      if (location.pathname === '/voice-lab/devices') {
        app.innerHTML = '<nav class="conversation-toolbar"><a href="/voice-lab">Atelier vocal</a><a href="/voice-lab/personas">Personnalités</a></nav><div id="voiceDeviceChecks"></div>';
        return await window.HouseholdDeviceCheck.load({ app: document.getElementById('voiceDeviceChecks'), esc, state, api, toast, transcribe, stopPlayback, setRuntime });
      }
      app.innerHTML = '<div class="empty">Page not found.</div>';
    } catch (error) {
      console.error('Household page initialization failed', error); setRuntime(false, 'unavailable');
      app.innerHTML = '<article class="card full danger-box"><h1>This page is temporarily unavailable.</h1><p>Try again in a moment.</p><button type="button" id="householdRetry">Try again</button></article>'; document.getElementById('householdRetry').onclick = () => location.reload();
    } finally {
      if (['/dad', '/dad/day', '/dad/memories', '/dad/history', '/dad/people', '/dad/family', '/dad/family/plants', '/panel', '/panel/shopping', '/kids', '/kids/sounds', '/kids/plants', '/lecture'].includes(location.pathname)) {
        window.HouseholdNavigation.mount(app, location.pathname);
      }
    }
  }

  document.addEventListener('DOMContentLoaded', start);
})();
