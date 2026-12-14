/* Browser audio transport. Persona and conversation state remain server-owned. */
(function (root) {
  'use strict';
  const Repair = (typeof module !== 'undefined' && module.exports ? require('./voice-repair') : root.AgentXVoiceRepair)?.VoiceRepair;
  const Recovery = (typeof module !== 'undefined' && module.exports ? require('./voice-recovery') : root.AgentXVoiceRecovery)?.VoiceRecovery;
  const speechLanguage = typeof module !== 'undefined' && module.exports ? require('./speech-language') : root.NestorSpeech;
  const spokenPresentation = typeof module !== 'undefined' && module.exports ? require('./spoken-presentation') : root.AgentXSpokenPresentation;
  const PlaybackHold = (typeof module !== 'undefined' && module.exports ? require('./playback-hold') : root.NestorPlaybackHold)?.PlaybackHold;
  const VoiceTimeline = (typeof module !== 'undefined' && module.exports ? require('./voice-timeline') : root.AgentXVoiceTimeline)?.VoiceTimeline;
  const { WakeWindow, controlWords, isStopControl, isSubtitleArtifact, Endpoint, SilenceGate, SpeculativeRecognition, TURN_END_SILENCE_MS, INTERRUPTION_END_SILENCE_MS, MINIMUM_VOICE_MS,
    EARLY_RECOGNITION_SILENCE_MS, RECOGNITION_WARM_INTERVAL_MS, MAX_CAPTURE_BYTES } =
    typeof module !== 'undefined' && module.exports ? require('./voice-capture') : root.AgentXVoiceCapture;
  // Capture while this script is evaluating; currentScript is null once the user opens the microphone.
  const scriptUrl = root.document?.currentScript?.src;
  const captureWorkletUrl = scriptUrl
    ? new URL('./voice-capture-worklet.js?v=1.46.0', scriptUrl).href
    : '/js/voice/voice-capture-worklet.js?v=1.46.0';

  function nextSpeechChunkLength(pending, first = false) {
    // Media paths stay whole for the final speech cleanup, including quoted
    // paths containing punctuation or spaces. Never stream their fragments.
    const mediaAt = pending.search(/\bMEDIA:/);
    const text = mediaAt < 0 ? pending : pending.slice(0, mediaAt);
    const minimum = first ? 1 : 35, maximum = 240;
    const abbreviation = /\b(?:M|Mme|Mlle|Mr|Mrs|Ms|Dr|Dre|Pr|Prof|St|Ste|etc|e\.g|i\.e)\.$/i;
    // A period needs following whitespace: at a token boundary it may still
    // become a decimal or a URL. Closing quotes/Markdown belong to the clause.
    const boundaries = /[.!?]+(?:[ \t]*["'»”’)*_])*(?:\s+|$)/g;
    for (const match of text.matchAll(boundaries)) {
      const punctuationEnd = match.index + match[0].search(/["'»”’)*_\s]|$/);
      if (text[match.index] === '.') {
        if (!/\s/.test(match[0]) || abbreviation.test(text.slice(0, punctuationEnd))) continue;
        if (/(?:^|\s)\p{L}\.$/u.test(text.slice(0, punctuationEnd))) continue;
        if (/(?:^|\n)[ \t]*\d{1,3}\.$/.test(text.slice(0, punctuationEnd))) continue;
      }
      const end = match.index + match[0].length;
      if (end > maximum) break;
      const clause = text.slice(0, end);
      if (['**', '__', '`'].some(marker => clause.split(marker).length % 2 === 0)) continue;
      if (end >= minimum) return end;
    }
    // Long unpunctuated prose cannot postpone speech indefinitely. Prefer a
    // word boundary and retain the tail for the next delta or final flush.
    if (text.length > maximum) {
      const end = text.lastIndexOf(' ', maximum);
      if (end > 0) return end + 1;
    }
    return 0;
  }

  const HOLDING = Object.freeze({
    fr: ['Un petit instant…'],
    en: ['Just one moment…']
  });
  // Silence before a reply's first words after which Nestor says one holding phrase.
  const HOLDING_DELAY_MS = 3000;
  // A holding phrase whose voice is not ready this long after it was due is dropped:
  // said that late, it only stands between the person and the answer.
  const HOLDING_LATE_MS = 1000;
  // Energy is not speech: a click, a keyboard or a door must not pause a reply. A sound
  // heard over a reply is recognized once it has gone on this long, and again when it
  // ends; only words hold the reply or interrupt it.
  const INTERRUPTION_PROBE_MS = 800;
  function holdingPhrase(language, index = 0) {
    const phrases = HOLDING[language === 'en' ? 'en' : 'fr'];
    return phrases[index % phrases.length];
  }

  // An accepted speech stream that will not be played is closed, not left open.
  function discardSpeech(speech) {
    try { speech?.body?.cancel?.().catch(() => {}); } catch { /* already consumed */ }
  }

  // Phone speaker delay can exceed the acoustic echo filter’s window.
  function isSpokenEcho(text, spoken) {
    const transcript = controlWords(text || ''), playback = controlWords(spoken || '');
    const heard = transcript.split(' ');
    if (!playback || (heard.length < 3 && !WakeWindow.standalone(transcript))) return false;
    const excerpt = ' ' + playback + ' ';
    if (excerpt.includes(' ' + transcript + ' ')) return true;
    // Compare a contiguous phrase. Shared vocabulary alone can discard a
    // child's change of person, object, number or time. A missing hesitation
    // or one reduced French determiner still allows a playback match.
    const withoutHesitation = value => value.split(' ').filter(word => !/^(?:euh|uh|um)$/.test(word));
    const words = withoutHesitation(transcript);
    if (words.length < 5) return false;
    const said = withoutHesitation(playback);
    return said.some((_, start) => {
      if (start + words.length > said.length) return false;
      let reduced = false;
      for (const [index, word] of words.entries()) {
        const original = said[start + index];
        if (word === original) continue;
        if (reduced || word !== 'les' || !/^(?:mes|tes|ses|ces)$/.test(original)) return false;
        reduced = true;
      }
      return true;
    });
  }

  // One contiguous microphone window and one expiring excerpt, owned by this
  // capture only. Never persisted or used as an inference input by replay.
  class AudioHistory {
    constructor(rate, now = () => Date.now(), guardSamples = 0) {
      this.rate = rate; this.now = now; this.buffer = new Float32Array(rate * 20 + guardSamples);
      this.rejected = new Uint8Array(this.buffer.length);
      this.offset = 0; this.length = 0; this.lastTime = null; this.candidate = null;
    }
    breakCapture() { this.buffer.fill(0); this.rejected.fill(0); this.offset = 0; this.length = 0; this.lastTime = null; }
    push(samples, time = this.now(), rejectedEcho = false) {
      if (this.lastTime !== null && time - this.lastTime > Math.max(250, samples.length / this.rate * 2000)) this.breakCapture();
      const tail = samples.length > this.buffer.length ? samples.subarray(samples.length - this.buffer.length) : samples;
      const first = Math.min(tail.length, this.buffer.length - this.offset);
      this.buffer.set(tail.subarray(0, first), this.offset);
      this.buffer.set(tail.subarray(first), 0);
      this.rejected.fill(rejectedEcho ? 1 : 0, this.offset, this.offset + first);
      this.rejected.fill(rejectedEcho ? 1 : 0, 0, tail.length - first);
      this.offset = (this.offset + tail.length) % this.buffer.length;
      this.length = Math.min(this.buffer.length, this.length + tail.length);
      this.lastTime = time;
    }
    forget() {
      clearTimeout(this.expiry);
      this.candidate?.samples.fill(0); this.candidate = null;
    }
    clear() { this.breakCapture(); this.forget(); }
    last() {
      if (this.candidate && this.now() >= this.candidate.expiresAt) { this.forget(); this.onExpire?.(); }
      return this.candidate;
    }
    freeze(kind = 'microphone', onExpire = () => {}, maxSamples = this.length) {
      if (!this.length) return null;
      this.forget();
      const length = Math.min(this.length, maxSamples);
      const samples = new Float32Array(length);
      const start = (this.offset - length + this.buffer.length) % this.buffer.length;
      const first = Math.min(length, this.buffer.length - start);
      samples.set(this.buffer.subarray(start, start + first));
      samples.set(this.buffer.subarray(0, length - first), first);
      let rejectedSamples = 0;
      for (let i = 0; i < length; i++) rejectedSamples += this.rejected[(start + i) % this.buffer.length];
      const capturedAt = this.now();
      this.candidate = { id: root.crypto.randomUUID(), samples, capturedAt, expiresAt: capturedAt + 120000,
        kind, rejectedSamples, stt: kind === 'utterance' ? 'pending' : 'not-sent', text: '', attempt: {} };
      this.onExpire = onExpire;
      this.expiry = setTimeout(() => { this.forget(); onExpire(); }, 120000);
      return this.candidate;
    }
    transcription(id, status, text = '', metadata = {}) {
      const last = this.last();
      if (last?.id !== id) return;
      last.stt = status; last.text = String(text).slice(0, 5000);
      for (const key of ['model', 'effectiveModel', 'language', 'detectedLanguage', 'turnId', 'control', 'recognitionMode', 'recognitionId']) {
        if (typeof metadata[key] === 'string') last.attempt[key] = metadata[key].slice(0, 160);
      }
      for (const key of ['sttMs', 'bytes', 'captureBytes']) {
        if (typeof metadata[key] === 'number' && Number.isFinite(metadata[key]) && metadata[key] >= 0) last.attempt[key] = metadata[key];
      }
      if (metadata.recognition?.schema === 1) {
        const evidence = metadata.recognition, safe = {};
        for (const key of ['queueMs', 'decodeMs', 'audioSeconds', 'speechSeconds']) {
          if (typeof evidence[key] === 'number' && Number.isFinite(evidence[key]) && evidence[key] >= 0) safe[key] = evidence[key];
        }
        if (['requested', 'detected', 'constrained'].includes(evidence.languageSource)) safe.languageSource = evidence.languageSource;
        last.attempt.recognition = safe;
      }
    }
  }

  // Browser AEC is the primary acoustic filter. Correlation with our own output
  // rejects delayed/scaled residual playback; it is not speaker recognition.
  class EchoGuard {
    constructor(rate) { this.step = Math.max(1, Math.round(rate / 2000)); this.limit = Math.ceil(rate / this.step * 0.35); this.history = []; }
    reset() { this.history = []; }
    downsample(samples) {
      const result = [];
      for (let i = 0; i < samples.length; i += this.step) {
        let sum = 0, count = Math.min(this.step, samples.length - i);
        for (let j = 0; j < count; j++) sum += samples[i + j];
        result.push(sum / count);
      }
      return result;
    }
    isEcho(samples, reference = new Float32Array(samples.length)) {
      const mic = this.downsample(samples), output = this.downsample(reference);
      this.history.push(...output);
      if (this.history.length > this.limit + mic.length) this.history.splice(0, this.history.length - this.limit - mic.length);
      const micPower = mic.reduce((sum, n) => sum + n * n, 0);
      if (micPower < 1e-7) return false;
      // Search the acoustic tail, including sub-frame delays. Work is bounded
      // to about 2 kHz / 350 ms and never persists raw audio.
      for (let start = this.history.length - mic.length; start >= 0; start--) {
        let dot = 0, power = 0;
        for (let i = 0; i < mic.length; i++) { const ref = this.history[start + i]; dot += mic[i] * ref; power += ref * ref; }
        if (power > 1e-6 && dot * dot / (micPower * power) > 0.64) return true;
      }
      return false;
    }
  }

  function wav(samples, rate) {
    const bytes = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(bytes);
    const word = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
    word(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true);
    word(8, 'WAVE'); word(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    word(36, 'data'); view.setUint32(40, samples.length * 2, true);
    samples.forEach((n, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, n)) * (n < 0 ? 32768 : 32767), true));
    return new Blob([bytes], { type: 'audio/wav' });
  }

  class Conversation {
    constructor(io, changed = () => {}) {
      this.io = io; this.changed = changed; this.epoch = 0;
      this.turnPending = false; this.state = 'idle'; this.session = null; this.audio = null;
      this.activeTurn = null;
      this.wake = new WakeWindow(io.now);
      this.wakeAck = null; this.repairs = this.io.repairConversation && Repair ? new Repair(this, isSpokenEcho) : null; this.recovery = Recovery ? new Recovery(this) : null;
      this.speculative = new SpeculativeRecognition((...args) => this.io.transcribeEarly(...args));
    }
    show(state, detail = '') { this.state = state; this.changed(state, detail); }
    current(epoch) { return epoch === this.epoch && !this.abort.signal.aborted; }
    owns(turn) { return this.current(turn.epoch) && this.activeTurn === turn && !turn.interrupted; }
    async start(selection, { automatic = false, inputDeviceId, deviceRecovery, wakeOnStart = false } = {}) {
      if (this.state === 'reviewing') {
        if (!automatic) this.io.microphoneIntent?.(true);
        if (this.recovery) { this.recovery.cancelRecognition(); this.recovery.failures = 0; }
        const epoch = this.epoch;
        this.show('resuming'); this.reviewSpeech?.abort();
        await this.reviewPlayback?.catch(() => {});
        if (this.current(epoch)) { this.audio.clearReview(); this.listen(epoch); }
        return;
      }
      if (!['idle', 'paused', 'error'].includes(this.state)) return;
      if (!automatic) this.io.microphoneIntent?.(true);
      this.repairs?.reset(); this.recovery?.reset(deviceRecovery); this.startSelection = selection;
      const epoch = ++this.epoch;
      this.abort = new AbortController();
      this.show(inputDeviceId ? 'resuming' : 'starting');
      const timeout = setTimeout(() => this.fail(Object.assign(new Error('Microphone start timed out. Check browser permission and try again.'), { code: 'VOICE_START_TIMEOUT' }), epoch), 30000);
      try {
        const audio = await this.io.openAudio(this.abort.signal, error => this.fail(error, epoch), { automatic, ...(inputDeviceId && { inputDeviceId }),
          ...(this.io.recoverCapture && this.recovery ? { onCaptureRecovery: event => this.recovery.capture(event, epoch) } : {}) });
        if (!this.current(epoch)) { audio.close(); return; }
        this.audio = audio;
        if (deviceRecovery && !await this.recovery.allowed(deviceRecovery)) throw this.recovery.deviceCheckError();
        if (!this.current(epoch)) return;
        const fresh = !this.session;
        const session = this.session || await this.io.createSession(selection, this.abort.signal);
        if (!this.current(epoch)) return;
        this.session = session; this.selection = selection;
        this.wake.arm();
        if (wakeOnStart && selection.wakeWord) this.wake.extend();
        this.warmRecognition(); // the greeting leaves it time to finish before the first utterance
        clearTimeout(timeout);
        if (fresh && this.io.greet) await this.greet(epoch);
        if (this.current(epoch)) this.listen(epoch);
      } catch (error) { this.fail(error, epoch); }
      finally { clearTimeout(timeout); }
    }
    // A new session speaks once its microphone, session and voice are ready, so
    // the user knows when to talk. A failed greeting never blocks listening.
    async greet(epoch) {
      const parent = this.abort.signal, controller = new AbortController(), { signal } = controller;
      const cancel = () => controller.abort();
      parent.addEventListener('abort', cancel, { once: true });
      const timeout = setTimeout(cancel, 8000);
      let speech;
      const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      const active = () => !signal.aborted && this.current(epoch);
      const play = async () => {
        // Take ownership as soon as synthesis resolves, even if the avatar never does.
        const received = Promise.resolve(this.io.greet(this.session, signal)).then(response => {
          if (active()) speech = response;
          else discardSpeech(response);
        });
        await Promise.all([received, Promise.resolve().then(() => this.io.readyToSpeak?.(signal))]);
        if (!speech || !active()) return;
        this.show('speaking');
        if (!active()) return;
        await this.audio.play(speech, signal);
        if (active()) await this.audio.settle?.(signal);
      };
      try {
        await Promise.race([play(), stopped]);
      } catch { /* listening starts regardless */ }
      finally {
        clearTimeout(timeout);
        parent.removeEventListener('abort', cancel);
        cancel(); // Also releases an active VoiX reader.
        discardSpeech(speech);
      }
    }
    // Language changes take effect on the next sentence.
    setLanguage(language) {
      if (!['auto', 'fr', 'en'].includes(language)) return false;
      if (this.selection?.language !== language) { this.dropEarly(); if (this.state !== 'transcribing') this.speculative.reset(); }
      if (this.selection) this.selection = { ...this.selection, language };
      return true;
    }
    setInterruption(enabled) {
      if (!this.selection || this.selection.interruption === !!enabled) return true;
      this.selection = { ...this.selection, interruption: !!enabled };
      const turn = this.activeTurn;
      if (turn && this.owns(turn) && this.audio) {
        if (enabled) this.monitor(turn);
        else if (turn.monitoring && !turn.candidate) {
          // A phrase already being recognized runs to completion.
          this.audio.quiet();
          turn.monitoring = false;
        }
      }
      return true;
    }
    setWakeWord(enabled) {
      if (!['idle', 'paused', 'error', 'listening'].includes(this.state)) return false;
      if (this.selection) this.selection = { ...this.selection, wakeWord: !!enabled };
      this.dropEarly(); this.speculative.reset();
      this.cancelWakeAck(); this.wake.arm(); this.captureFollowup = false;
      if (this.state === 'listening') { this.audio.quiet(); this.listen(this.epoch); }
      return true;
    }
    // Someone starts speaking: a surface that can do so wakes speech recognition now,
    // while the utterance is still being said, so it is not transcribed as the first
    // inference after a pause. Never more often than recognition itself goes cold.
    warmRecognition() {
      const now = this.io.now ? this.io.now() : Date.now();
      if (typeof this.io.warm !== 'function' || now - (this.recognitionWarmAt ?? -Infinity) < RECOGNITION_WARM_INTERVAL_MS) return;
      this.recognitionWarmAt = now;
      const { signal } = this.abort;
      Promise.resolve().then(() => !signal.aborted && this.io.warm(signal)).catch(() => {});
    }
    listen(epoch, detail = '') {
      if (!this.current(epoch)) return;
      this.show(this.recovery?.captureWaiting ? 'recovering' : 'listening', this.recovery?.captureWaiting ? this.recovery.captureMessage() : detail);
      this.captureFollowup = this.wake.active();
      this.audio.listen((blob, capture) => this.exchange(blob, epoch, capture), () => {
        this.repairs?.speech(epoch);
        this.warmRecognition();
        this.cancelWakeAck();
        this.captureFollowup = this.wake.active();
        if (this.current(epoch)) this.show('hearing');
      }, { progressive: typeof this.io.transcribeEarly === 'function',
        onEarly: (blob, info) => this.recognizeEarly(blob, epoch, info), onEarlyCancel: id => this.dropEarly(id) });
    }
    cancelWakeAck() {
      const ack = this.wakeAck;
      if (!ack) return;
      this.wakeAck = null;
      clearTimeout(ack.timer);
      ack.speech.abort();
      discardSpeech(ack.response);
    }
    acknowledgeWake(epoch) {
      const session = this.session;
      const ack = { speech: new AbortController(), timer: null }, wake = this.wake.pending;
      this.wakeAck = ack;
      const current = () => this.current(epoch) && this.session === session;
      const owns = () => this.wakeAck === ack && current();
      const finish = () => {
        if (this.wakeAck !== ack) return;
        this.cancelWakeAck();
        if (ack.response && current() && !this.wakeAck && !this.activeTurn && !this.turnPending && this.state === 'speaking') {
          this.show('listening'); // Capture and its speech callback stayed active.
        }
      };
      // Keep the microphone live. A command begun during this short gap, TTS,
      // or playback cancels the acknowledgement and takes the normal turn path.
      ack.timer = setTimeout(async () => {
        ack.timer = setTimeout(finish, 4000);
        try {
          if (!owns() || this.state !== 'listening') return;
          const response = await this.io.synthesize(this.io.wakeReply?.() || { text: "Je t'écoute.", language: 'fr' }, ack.speech.signal);
          if (!owns() || this.state !== 'listening') { discardSpeech(response); return; }
          if (!response) return;
          ack.response = response;
          this.show('speaking');
          if (!owns() || this.state !== 'speaking') return;
          await this.audio.play(response, ack.speech.signal, false, null, { onSignalScheduled: () => {
            if (owns() && wake && this.wake.pending === wake && wake.ackSignalAt === undefined) wake.ackSignalAt = this.wake.now();
          } });
          if (!owns() || this.state !== 'speaking') return;
          await this.audio.settle?.(ack.speech.signal);
          if (owns() && this.state === 'speaking') this.wake.extend();
        } catch { /* Wake speech is optional. */ }
        finally { finish(); }
      }, this.io.wakeAckDelayMs ?? 200);
    }
    // The background brain may add one short remark at a natural pause (#169):
    // only while listening (awake, if the wake word is on) with no turn in flight.
    // Background results use the same speech confirmation as an ordinary reply.
    async interject(reply, { onScheduled, readAloud = false, preserveLanguage = false } = {}) {
      const epoch = this.epoch;
      const idle = () => !this.repairs?.pending && !this.repairs?.carry && this.current(epoch) && this.state === 'listening' && !this.activeTurn && !this.turnPending
        && (!this.selection?.wakeWord || this.wake.active());
      if (!reply?.text || !this.audio || !idle()) return false;
      const lifetimeSignal = this.abort.signal;
      let turn;
      const cancel = () => { turn?.speech.abort(); this.releaseCandidate(turn); };
      try {
        // Saved work belongs to its accepted turn; newer browser preferences
        // apply to new turns, not the retained result or its explicit replay.
        const language = preserveLanguage && speechLanguage.normalizeSpeechLanguage(reply.language)
          || speechLanguage.turnSpeechLanguage(reply.text, reply.language, this.selection?.language);
        const segments = speechLanguage.splitSpeechText((this.io.speechText || speechLanguage.speechText)(reply.text, { readAloud }));
        if (!segments.length) return false;
        turn = { epoch, id: root.crypto.randomUUID(), request: new AbortController(), speech: new AbortController(),
          interrupted: false, local: true, speaker: reply.speaker, replyStarted: false, spoken: '' };
        this.activeTurn = turn;
        lifetimeSignal.addEventListener('abort', cancel, { once: true });
        this.audio.quiet(); this.monitor(turn); this.show('preparing');
        let scheduled = false, failedSpeech = null;
        for (const segment of segments) {
          const synthesize = () => this.io.synthesize({ ...reply, text: segment, language,
            ...(failedSpeech && { after: failedSpeech }) }, turn.speech.signal);
          let audio = await synthesize();
          if (!this.owns(turn)) { discardSpeech(audio); return false; }
          turn.spoken = (turn.spoken + ' ' + segment).slice(-800);
          this.show('speaking'); turn.replyStarted = true;
          const callbacks = { onScheduled() { if (!scheduled) { scheduled = true; onScheduled?.(); } } };
          try { await this.audio.play(audio, turn.speech.signal, false, null, callbacks); }
          catch (error) {
            if (error.playbackStarted || failedSpeech || turn.speech.signal.aborted || !this.owns(turn)) throw error;
            failedSpeech = audio; this.show('preparing'); audio = await synthesize();
            if (!this.owns(turn)) { discardSpeech(audio); return false; }
            this.show('speaking');
            await this.audio.play(audio, turn.speech.signal, false, null, callbacks);
          }
          if (!this.owns(turn)) return false;
        }
        if (reply.sound && this.owns(turn)) await this.playClip(turn, reply.sound);
        await this.audio.settle?.(turn.speech.signal);
        await this.awaitCandidate(turn);
        if (!this.owns(turn)) return false;
        if (this.selection?.wakeWord) this.wake.extend();
        return true;
      } catch {
        return false;
      } finally {
        lifetimeSignal.removeEventListener('abort', cancel);
        this.releaseCandidate(turn);
        if (turn && this.current(epoch) && this.activeTurn === turn && !turn.interrupted) {
          this.activeTurn = null; this.listen(epoch);
        }
      }
    }
    monitor(turn) {
      if (this.recovery?.captureWaiting) return;
      if (turn.monitoring || !this.audio.canInterrupt || this.selection.interruption === false || !turn.local && !this.io.interrupt) return;
      turn.monitoring = true;
      this.audio.listen((blob, capture) => this.exchange(blob, turn.epoch, capture), () => {
        this.repairs?.speech(turn.epoch);
        // A Stop or speaker echo must not launch GPU work before the bounded
        // control detector has heard the complete utterance.
        this.captureFollowup = true;
        // Standalone consumers can adopt the optional hold asset separately.
        if (this.state === 'speaking' && !this.audio.holdPlayback) { this.interrupt(turn); return; }
        if (this.owns(turn)) {
          // Energy alone is not speech: the sound is a candidate and the reply goes on.
          // Words found in it hold the reply; only confirmed speech or a control cancels it.
          if (!turn.candidate) {
            let resolve;
            const promise = new Promise(done => { resolve = done; });
            turn.candidate = { promise, resolve, held: false, wasSpeaking: false };
          }
          if (!turn.replyStarted) this.show('hearing');
        }
      }, { interruptible: true, replyStarted: () => turn.replyStarted === true, onProbe: blob => this.probeCandidate(turn, blob) });
    }
    // The candidate has gone on long enough to hold words: recognize what was heard so
    // far. Words hold the reply, reversibly, until the whole utterance is recognized.
    async probeCandidate(turn, blob) {
      const candidate = turn.candidate;
      if (!candidate || candidate.held || !this.owns(turn)) return;
      let result = null;
      try { result = await this.io.transcribe(blob, this.selection.language, this.abort.signal); } catch { /* the whole sound is still recognized when it ends */ }
      let text = typeof result === 'string' ? result : String(result?.text || '');
      const stopControl = result?.control === 'stop' || isStopControl(text);
      if (!stopControl && (isSubtitleArtifact(text) || isSpokenEcho(text, turn.spoken))) text = '';
      if (turn.candidate !== candidate || !this.owns(turn)) return;
      if (!(text.trim() || stopControl)) {
        // No words so far: a reply that was waiting for this sound may start.
        candidate.cleared = true; candidate.resolve(); return;
      }
      candidate.held = true; candidate.wasSpeaking = this.state === 'speaking';
      this.audio.holdPlayback?.();
      this.show('hearing');
    }
    releaseCandidate(turn) {
      const candidate = turn?.candidate;
      if (turn) turn.candidate = null;
      candidate?.resolve();
    }
    // A reply never starts over a sound that may still be a person: it waits until that
    // sound is recognized, a moment. Once the reply is under way, only words make it wait.
    async awaitCandidate(turn) {
      const waits = candidate => candidate && (candidate.held || !(candidate.cleared || turn.replyStarted));
      while (waits(turn.candidate) && this.owns(turn)) await turn.candidate.promise;
    }
    resumeCandidate(turn) {
      const candidate = turn.candidate;
      if (candidate?.held) { this.audio.resumePlayback?.(); this.show(candidate.wasSpeaking ? 'speaking' : 'thinking'); }
      else if (!turn.replyStarted) this.show('thinking');
      turn.monitoring = false;
      this.monitor(turn);
      this.releaseCandidate(turn);
    }
    // `stop` marks the spoken or pressed stop control: only that cancels work a
    // surface lets continue in the background (a team member's turn).
    interrupt(turn = this.activeTurn, { stop = false, source = 'speech' } = {}) {
      if (!turn || !this.owns(turn)) return;
      turn.timeline?.finish('interrupted', stop ? (source === 'button' ? 'button_stop' : 'spoken_stop') : 'barge_in');
      turn.interrupted = true;
      turn.speech.abort(); // Stop sound now; keep the microphone and session.
      this.audio.resumePlayback?.(); // Release the held clock after cancelling its sources.
      if (!turn.local) this.io.interrupted?.();
      this.show('hearing');
      // The server acknowledges only after the old turn's audit/lock settle.
      // Do not abort its HTTP stream first: that would look like a lost page.
      turn.interruption = Promise.resolve().then(() => turn.local ? undefined : this.io.interrupt(this.session, turn.id, this.abort.signal, { stop }))
        .then(() => { turn.interruptionSettled = true; turn.request.abort(); if (this.activeTurn === turn) this.turnPending = false; })
        .catch(error => { this.fail(error, turn.epoch); throw error; });
      turn.interruption.catch(() => {}); // handled when the captured utterance arrives
    }
    // Recognition of a pause that may be the end of the turn (see EARLY_RECOGNITION_SILENCE_MS).
    // Only a surface that offers `transcribeEarly` takes part; its failure is never the turn's.
    recognizeEarly(blob, epoch, { id, progressive = false } = {}) {
      this.dropEarly();
      if (typeof this.io.transcribeEarly !== 'function' || !this.current(epoch) || !['listening', 'hearing'].includes(this.state)) return;
      if (progressive) {
        this.early = this.speculative.offer(blob, this.selection.language, this.abort.signal, { id, progressive });
        return;
      }
      const abort = new AbortController(), cancel = () => abort.abort();
      this.abort.signal.addEventListener('abort', cancel, { once: true });
      let request;
      try { request = this.io.transcribeEarly(blob, this.selection.language, abort.signal); } catch { request = null; }
      if (!request) { this.abort.signal.removeEventListener('abort', cancel); return; }
      this.early = { id, abort, bytes: blob.size, result: Promise.resolve(request).then(value => ({ value }), () => null)
        .finally(() => this.abort.signal.removeEventListener('abort', cancel)) };
    }
    dropEarly(id) {
      if (!this.early || (id !== undefined && this.early.id !== id)) return;
      if (this.early.progressive) this.speculative.invalidate(id);
      else this.early.abort.abort();
      this.early = null;
    }
    async exchange(blob, epoch, capture = {}) {
      const previous = this.activeTurn;
      // A sound heard over a reply that kept playing is still recognized when it ends.
      const overReply = !!previous?.candidate && !previous.candidate.held && !!previous.replyStarted;
      if (!this.current(epoch) || !(overReply || ['listening', 'hearing'].includes(this.state))) return;
      this.cancelWakeAck();
      const wakeFollowup = this.captureFollowup;
      const recognitionLanguage = this.selection.language;
      this.audio.quiet();
      if (!overReply) this.show('transcribing');
      const turn = { epoch, id: root.crypto.randomUUID(), request: new AbortController(), speech: new AbortController(), interrupted: false };
      // The end of the person's speech has just been decided: a surface that keeps
      // voice timings gets this turn's timeline from that moment.
      if (this.io.timings && VoiceTimeline) turn.timeline = new VoiceTimeline(this.io.now);
      if (turn.timeline) turn.timeline.boundary = capture.boundary;
      turn.timeline?.measure('silenceMs', capture.silenceMs); turn.timeline?.measure('audioMs', capture.audioMs);
      if (!overReply) this.io.transcriptionStarted?.(turn.id);
      const lifetimeSignal = this.abort.signal;
      const excerptId = this.audio.reviewStatus?.().id;
      this.audio.recordTranscription?.(excerptId, 'pending', '', { turnId: turn.id, bytes: blob.size });
      let transcribed = false, captureOutcome = 'failed', afterListening;
      const cancel = () => { turn.request.abort(); turn.speech.abort(); this.releaseCandidate(turn); };
      lifetimeSignal.addEventListener('abort', cancel, { once: true });
      try {
        // Transcription may run while the explicit interruption settles, but
        // another model turn must wait for the acknowledgement.
        // The pause that ended the turn already had its recognition started: use it.
        const early = this.early && capture.earlyId != null && this.early.id === capture.earlyId ? this.early : null;
        if (!early) this.dropEarly();
        this.early = null;
        const offered = early && (await early.result)?.value;
        // An early decode can settle after Pause and a new listening epoch.
        // Do not send the old capture to recognition using the new signal.
        if (!this.current(epoch)) return;
        const result = offered || await this.io.transcribe(blob, recognitionLanguage, lifetimeSignal);
        let text = typeof result === 'string' ? result : String(result?.text || '');
        const stopControl = result?.control === 'stop' || isStopControl(text);
        if (!this.current(epoch)) return;
        if (this.recovery) this.recovery.failures = 0;
        transcribed = true; captureOutcome = stopControl ? 'stop' : text.trim() ? 'recognized' : 'empty'; turn.timeline?.mark('sttDone'); turn.timeline?.measure('sttServer', result?.sttMs);
        turn.timeline?.transcription(result, { mode: offered ? early.progressive ? 'progressive' : 'early' : 'complete',
          submittedBytes: offered ? early.bytes : blob.size, captureBytes: blob.size });
        if (!overReply) this.io.transcriptionDone?.(turn.id, turn.timeline?.values());
        this.recognitionWarmAt = this.io.now ? this.io.now() : Date.now(); // it just ran
        this.audio.recordTranscription?.(excerptId, stopControl ? 'control' : text.trim() ? 'transcribed' : 'empty', text,
          { ...(typeof result === 'object' && result ? result : {}), bytes: offered ? early.bytes : blob.size,
            captureBytes: blob.size, recognitionMode: offered ? early.progressive ? 'progressive' : 'early' : 'complete' });
        if (!stopControl && isSubtitleArtifact(text)) { text = ''; captureOutcome = 'subtitle_artifact'; }
        if (previous?.candidate && !stopControl && isSpokenEcho(text, previous.spoken)) { text = ''; captureOutcome = 'echo'; }
        // A local command stays on this surface. Only commands that change the
        // conversation settle the current reply before running.
        const local = !stopControl && text.trim()
          ? this.io.localControl?.(text, { followup: !this.selection.wakeWord || wakeFollowup }) : null;
        if (local) {
          captureOutcome = 'local';
          if (local.addressed && this.selection.wakeWord) this.wake.extend();
        }
        if (previous?.candidate && this.owns(previous)) {
          if ((local && !local.afterListening) || (!text.trim() && !stopControl)) { this.resumeCandidate(previous); return; }
          this.interrupt(previous, { stop: stopControl || isStopControl(text) });
          this.releaseCandidate(previous);
        }
        if (previous?.interruption) {
          if (!previous.interruptionSettled) this.show('waiting');
          await previous.interruption;
        }
        if (!this.current(epoch)) return;
        if (stopControl || isStopControl(text) || local) {
          this.repairs?.reset();
          // A confirmed stop is a local control in every listening phase,
          // before wake acknowledgement. Never start a model turn to say
          // speech has stopped. A correction/question still runs below.
          this.activeTurn = null; this.turnPending = false;
          this.listen(epoch, local?.status);
          if (local?.action === 'wake') {
            this.wake.record('separate', capture.speechOnsetAt);
            this.acknowledgeWake(epoch);
          } else this.wake.take();
          afterListening = local?.afterListening;
          return;
        }
        if (text.trim() && (this.selection.wakeWord || (this.io.wakeReply && WakeWindow.standalone(text)))) {
          const accepted = this.wake.accept(text, wakeFollowup);
          captureOutcome = accepted.standby ? 'local' : accepted.activated ? 'activation' : accepted.text ? 'recognized' : 'not_addressed';
          if (accepted.standby) this.io.enteredStandby?.();
          text = accepted.text;
          if (accepted.activated) this.wake.record(text ? 'joined' : 'separate', capture.speechOnsetAt);
          if (accepted.activated && !text) {
            this.activeTurn = null; this.turnPending = false;
            this.listen(epoch);
            this.acknowledgeWake(epoch);
            return;
          }
        }
        if (!text.trim()) { this.activeTurn = null; this.turnPending = false; this.listen(epoch); return; }
        if (this.repairs) { text = await this.repairs.collect(text, turn, epoch, previous?.spoken); if (!text || !this.current(epoch)) return; }
        const wake = this.wake.take();
        if (wake) turn.timeline?.bindWake(wake);
        await this.respond(turn, text, epoch, result?.detectedLanguage, { preferredLanguage: recognitionLanguage });
      } catch (error) {
        if (!turn.interrupted && turn.timeline?.marks.firstAudio !== undefined) turn.timeline.finish('playback_error', 'request_error');
        if (!turn.interrupted && this.current(epoch)) {
          if (!transcribed) this.audio.recordTranscription?.(excerptId, 'failed');
          if (!transcribed && previous?.candidate && this.owns(previous)) {
            this.resumeCandidate(previous); return;
          }
          if (!transcribed && !previous && this.recovery?.recognition(error, epoch)) return;
          // Before a model turn exists, an STT failure is safe to inspect with
          // capture disabled. A device failure still closes and clears audio.
          if (!transcribed && !previous && this.audio.reviewStatus?.().id) {
            this.audio.quiet();
            this.show('reviewing', this.io.recoverCapture && this.recovery ? this.recovery.reviewMessage(error) : 'Transcription failed. Replay the captured audio, then resume when ready.');
          } else this.fail(error, epoch);
        }
      } finally {
        // Playback can already be queued while a stream is being cancelled.
        if (turn.interrupted) { turn.speech.abort(); await turn.interruption?.catch(() => {}); }
        lifetimeSignal.removeEventListener('abort', cancel);
        if (!overReply) this.io.transcriptionEnded?.(turn.id, { outcome: lifetimeSignal.aborted ? 'cancelled' : captureOutcome });
        this.reportTimeline(turn); // a turn that ended before any reply audio
        if (afterListening && this.current(epoch)) await afterListening();
      }
    }
    // A surface receives the scheduling snapshot and subsequent changed terminal evidence:
    // when the reply's first clause starts playing, else when the turn ends.
    reportTimeline(turn) {
      void turn.timeline?.report(values => this.io.timings(turn.session, turn.id, values), () => turn.interrupted, turn.requestEnded);
    }
    // One model turn, spoken or typed: stream the reply, speak it clause by
    // clause, play a structured recording, then listen again.
    async respond(turn, text, epoch, detectedLanguage, { inputChannel = 'voice', attachments = [], preferredLanguage = this.selection.language, requestPolicy = this.io.requestPolicy?.() } = {}) {
      this.activeTurn = turn;
      this.io.message('user', text, false, null, attachments);
      this.show('thinking'); this.turnPending = true;
      let pending = '', streamed = false, firstChunk = true, speechError = null, speechFailure = 'synthesis_error', playback = Promise.resolve();
      let synthesis = Promise.resolve(), prefetchSlot = Promise.resolve();
      let spokenLanguage = speechLanguage.turnSpeechLanguage(text, detectedLanguage, preferredLanguage, this.session?.defaultLanguage);
      const readAloud = spokenPresentation.readingRequested(text);
      let replyLanguageChosen = false;
      // Waiting notices have their own audio; only reply clauses contribute first-audio marks.
      const speakSegment = (text, notice = false) => {
        const optionalNotice = notice && this.io.naturalFamilySpeech;
        text = (this.io.speechText || speechLanguage.speechText)(text, { readAloud });
        if (!text.trim() || !this.owns(turn)) return false;
        // In automatic mode the reply's own words choose its voice once. A
        // mistaken STT language must not read a French answer in English.
        if (!notice && !replyLanguageChosen) {
          spokenLanguage = speechLanguage.replySpeechLanguage(text, spokenLanguage);
          replyLanguageChosen = speechLanguage.scoreSpeechLanguage(text).decided;
        }
        const language = spokenLanguage;
        if (this.io.naturalFamilySpeech && language === 'fr') text = speechLanguage.frenchDateTimeText(text);
        if (!notice) turn.timeline?.mark('firstClause');
        const previousPlayback = playback, availableSlot = prefetchSlot;
        // A voice whose accepted stream failed while it played is left for the
        // rest of the turn: `after` asks the surface for the one that follows it.
        let preparedAfter = null;
        const synthesize = () => {
          preparedAfter = turn.voiceFailure || null;
          if (!notice) turn.timeline?.mark('ttsRequested');
          return Promise.resolve(this.io.synthesize({ text, language, ...(preparedAfter && { after: preparedAfter.speech }) }, turn.speech.signal))
            .then(value => { if (!notice) turn.timeline?.mark('ttsReady'); return value; });
        };
        // Serialize synthesis, at most one clause ahead of the current sound.
        // A third clause waits for the first playback to finish, bounding audio.
        const prepared = synthesis.then(() => availableSlot).then(() => {
          if (!this.owns(turn) || speechError) return;
          return synthesize();
        }).catch(error => { if (!turn.interrupted && !optionalNotice) speechError = error; });
        synthesis = prepared;
        playback = previousPlayback.then(async () => {
          await this.awaitCandidate(turn);
          if (!this.owns(turn) || speechError) return;
          this.show('preparing');
          let bytes = await prepared;
          if (optionalNotice && !bytes) return;
          await this.awaitCandidate(turn);
          if (!this.owns(turn) || speechError) return;
          // Prepared with the voice that has since failed: prepare it again, unheard.
          if (turn.voiceFailure && preparedAfter !== turn.voiceFailure) {
            discardSpeech(bytes); bytes = await synthesize();
            await this.awaitCandidate(turn);
            if (!this.owns(turn)) return;
          }
          this.monitor(turn);
          this.show('speaking'); turn.replyStarted = true;
          turn.spoken = ((turn.spoken || '') + ' ' + text).slice(-800);
          // Preserve firstAudio as the legacy playback-request offset.
          // Actual scheduling comes from the player and can follow silent padding.
          if (!notice) turn.timeline?.mark('firstAudio');
          let receipt;
          const callbacks = notice ? {} : {
            onReceipt: value => { receipt = value; },
            onScheduled: () => {
              turn.timeline?.scheduledVoice(bytes?.browserSpeech ? { provider: 'browser', language } : receipt);
              turn.timeline?.mark('firstFrameScheduled');
            },
            onFirstBytes: () => turn.timeline?.mark('firstAudioBytes'),
            onSignalScheduled: estimate => {
              turn.timeline?.mark('firstSignalScheduled');
              if (Number.isFinite(estimate?.aheadMs)) {
                turn.timeline?.mark('firstSignalOutput', estimate.aheadMs);
                turn.timeline?.measure('outputLatencyMs', estimate.outputLatencyMs);
                turn.timeline?.measure('playbackQueueMs', estimate.queueMs);
              }
              this.reportTimeline(turn);
            },
          };
          try { await this.audio.play(bytes, turn.speech.signal, false, null, callbacks); }
          catch (error) {
            // An accepted stream can still fail while it plays (its engine stopped).
            // Say that one clause again with the next voice; never twice in a turn.
            if (error.playbackStarted || turn.voiceFailure || turn.speech.signal.aborted || !this.owns(turn)) throw error;
            receipt = null; turn.voiceFailure = { speech: bytes };
            this.show('preparing');
            bytes = await synthesize();
            await this.awaitCandidate(turn);
            if (!this.owns(turn)) return;
            this.show('speaking');
            await this.audio.play(bytes, turn.speech.signal, false, null, callbacks);
          }
        }).catch(error => { if (!turn.interrupted && !optionalNotice) { speechError = error; speechFailure = 'playback_error'; } });
        prefetchSlot = previousPlayback;
        return true;
      };
      // Only adapters with an explicit delay speak a holding phrase. Track its words for echo rejection.
      // The phrase never delays the answer: it is dropped when reply text arrives
      // before it plays, and it does not hold the synthesis of the first clause.
      let holdingSpeech = null;
      const speak = (text, notice = false) => {
        let scheduled = false;
        for (const segment of speechLanguage.splitSpeechText((this.io.speechText || speechLanguage.speechText)(text, { readAloud }))) scheduled = speakSegment(segment, notice) || scheduled;
        return scheduled;
      };
      const dropHolding = () => { if (holdingSpeech && !holdingSpeech.playing) holdingSpeech.abort.abort(); };
      let serviceNotice = false;
      // One waiting phrase per turn: the timed phrase of an adapter that opted in, or the reaction
      // the surface chose for this turn. The reply's first words always come first; a service
      // notice also replaces a reaction, which would only stand between it and the answer.
      const sayHolding = (source, played, reaction = false) => {
        if (streamed || holdingSpeech || (reaction && serviceNotice) || !this.owns(turn) || turn.interrupted) return;
        const phrase = (this.io.speechText || speechLanguage.speechText)(source);
        if (!phrase.trim()) return;
        const hold = holdingSpeech = { abort: new AbortController(), playing: false, reaction };
        const clock = () => (this.io.now ? this.io.now() : Date.now()), due = clock();
        const cancel = () => hold.abort.abort();
        turn.speech.signal.addEventListener('abort', cancel, { once: true });
        const prepared = Promise.resolve().then(() => this.io.synthesize({ text: phrase, language: spokenLanguage }, hold.abort.signal));
        prepared.catch(() => {});
        playback = playback.then(async () => {
          const bytes = await prepared;
          await this.awaitCandidate(turn);
          if (hold.abort.signal.aborted || !this.owns(turn) || speechError) return;
          if (clock() - due > (this.io.holdingLateMs ?? HOLDING_LATE_MS)) { discardSpeech(bytes); return; }
          hold.playing = true; turn.timeline?.mark('holdingPhrase'); played?.();
          this.monitor(turn); this.show('speaking');
          turn.spoken = ((turn.spoken || '') + ' ' + phrase).slice(-800); // only a phrase that plays can be heard back
          await this.audio.play(bytes, hold.abort.signal);
          turn.timeline?.mark('holdingEnd');
          // Nestor is still thinking once the phrase ends; do not show it as speaking.
          if (!streamed && this.owns(turn) && this.turnPending && this.state === 'speaking') this.show('thinking');
        }).catch(() => {}).finally(() => turn.speech.signal.removeEventListener('abort', cancel));
      };
      if (this.io.prepareTurnSession) {
        const prepared = await this.io.prepareTurnSession(this.session, requestPolicy, turn.request.signal);
        if (!this.owns(turn)) return;
        this.session = prepared;
      }
      turn.session = this.session; turn.timeline?.mark('requestSent');
      const response = this.io.turn(this.session, text, turn.request.signal, (delta, language) => {
        if (!this.owns(turn)) return;
        if (!streamed && speechLanguage.explicitSpeechLanguage(language)) spokenLanguage = language;
        streamed = true; pending += delta; dropHolding(); turn.timeline?.mark('firstDelta');
        let length;
        while ((length = nextSpeechChunkLength(pending, firstChunk))) {
          if (speak(pending.slice(0, length))) firstChunk = false;
          pending = pending.slice(length);
        }
      }, { turnId: turn.id, inputChannel, requestPolicy, onNotice: text => { serviceNotice = true; if (holdingSpeech?.reaction) dropHolding(); return speak(text, true); },
        onReaction: (text, played) => sayHolding(text, played, true),
        // The surface reports that every spoken word was sent: say the last clause
        // now rather than when the turn completes (its closing work can be slow).
        onSayEnd: () => { if (this.owns(turn) && streamed) { speak(pending); pending = ''; } },
        ...(attachments.length && { attachmentIds: attachments.map(item => item.id) }) });
      const holdingDelay = this.io.holdingDelayMs ?? null;
      const holding = holdingDelay === null ? null : setTimeout(() => sayHolding(holdingPhrase(spokenLanguage, this.holdingIndex = (this.holdingIndex || 0) + 1)), holdingDelay);
      holding?.unref?.();
      turn.requestEnded = response.then(() => {}, () => {}).finally(() => clearTimeout(holding));
      // Listen during inference, but confirm speech before cancelling it.
      // Playback still stops immediately when the user speaks over Nestor.
      this.monitor(turn);
      const reply = await response;
      if (reply.awaitingOriginalReply) turn.timeline = null; // A receipt must not overwrite the original turn’s playback evidence.
      turn.timeline?.mark('firstDelta'); // an unstreamed reply: its text arrives with the completed turn
      await this.awaitCandidate(turn);
      if (!this.owns(turn)) return;
      this.turnPending = false;
      if (reply.sound) turn.timeline?.planClip(reply.sound.id);
      this.io.message('assistant', reply.text, false, reply.sound, [], undefined, turn.id);
      if (!streamed && reply.language) spokenLanguage = reply.language;
      dropHolding();
      speak(streamed ? pending : spokenPresentation.ordinarySpeech(reply.text, { language: spokenLanguage,
        readAloud, preserveSafety: reply.preserveSafety === true }));
      await playback;
      if (speechError) { turn.timeline?.finish('playback_error', speechFailure); throw speechError; }
      if (!this.owns(turn)) return;
      if (reply.sound) await this.playClip(turn, reply.sound);
      await this.audio.settle?.(turn.speech.signal);
      if (!this.owns(turn)) return;
      if (turn.timeline?.marks.firstAudio !== undefined) turn.timeline.finish('completed');
      if (this.selection.wakeWord) this.wake.extend();
      this.activeTurn = null;
      if (!this.io.afterReply?.(reply)) this.listen(epoch);
    }
    async playClip(turn, sound) {
      try {
        this.show('preparing');
        const bytes = await recording(sound, turn.speech.signal);
        await this.awaitCandidate(turn); if (!this.owns(turn)) return;
        this.monitor(turn); this.show('speaking');
        await this.audio.play(bytes, turn.speech.signal, false, sound.gain, { onScheduled: () => { if (this.owns(turn)) turn.timeline?.mark('clipStarted'); } });
        if (this.owns(turn)) turn.timeline?.completeClip();
      } catch (error) { turn.timeline?.finish('playback_error', 'clip_error'); throw error; }
    }
    // A message typed while the voice conversation waits is the same turn as a
    // spoken one: Nestor answers on screen and aloud, then listens again.
    canType() { return ['listening', 'recovering'].includes(this.state) && !this.activeTurn && !this.turnPending && Boolean(this.session && this.audio); }
    async typed(text, { attachments = [], requestPolicy = this.io.requestPolicy?.() } = {}) {
      const epoch = this.epoch;
      text = String(text || '').trim();
      if (!text || !this.canType() || !this.current(epoch)) return false;
      this.wake.take(); this.cancelWakeAck(); this.repairs?.reset(); this.recovery?.userInput();
      this.audio.quiet();
      const turn = { epoch, id: root.crypto.randomUUID(), request: new AbortController(), speech: new AbortController(), interrupted: false };
      const lifetimeSignal = this.abort.signal;
      const cancel = () => { turn.request.abort(); turn.speech.abort(); this.releaseCandidate(turn); };
      lifetimeSignal.addEventListener('abort', cancel, { once: true });
      try {
        await this.respond(turn, text, epoch, null, { inputChannel: 'text', attachments, requestPolicy });
        return true;
      } catch (error) {
        if (!turn.interrupted && this.current(epoch)) this.fail(error, epoch);
        return false;
      } finally {
        if (turn.interrupted) { turn.speech.abort(); await turn.interruption?.catch(() => {}); }
        lifetimeSignal.removeEventListener('abort', cancel);
      }
    }
    review(source = 'microphone') {
      if (!['listening', 'hearing', 'reviewing'].includes(this.state) || this.activeTurn || this.turnPending) return false;
      if (!this.audio?.freezeReview(source)) return false;
      this.wake.take();
      this.dropEarly(); this.speculative.reset(); this.repairs?.reset(); this.recovery?.userInput();
      this.reviewSpeech?.abort(); this.audio.quiet();
      this.show('reviewing');
      return true;
    }
    async replay() {
      if (this.state !== 'reviewing') return;
      this.reviewSpeech?.abort();
      const speech = new AbortController(); this.reviewSpeech = speech;
      try { this.reviewPlayback = this.audio.playReview(speech.signal); await this.reviewPlayback; }
      catch (error) { if (!speech.signal.aborted && this.state === 'reviewing') this.show('reviewing', error.message); }
    }
    forgetReview() { this.reviewSpeech?.abort(); this.audio?.clearReview(); }
    // Pausing, a hidden page or a failure keeps the session, so resuming continues the
    // conversation the page still shows. Only an explicit end (or a new/other conversation)
    // forgets it; a forgotten session made the next start silently open an empty one.
    pause() { try { this.io.microphoneIntent?.(false); } finally { this.stop(true, '', { reason: 'user_pause' }); } }
    retryRecognition() { this.recovery?.retry(); }
    stop(paused = false, detail = '', { forget = !paused, reason = paused ? 'suspended' : 'session_ended' } = {}) {
      this.activeTurn?.timeline?.finish(reason === 'user_pause' ? 'user_paused' : 'interrupted', reason);
      this.repairs?.reset(); this.recovery?.reset();
      if (forget) this.session = null;
      this.turnPending = false;
      this.cancelWakeAck();
      this.wake.arm();
      ++this.epoch;
      this.activeTurn?.request.abort(); this.activeTurn?.speech.abort(); this.activeTurn = null;
      this.dropEarly(); this.speculative.reset();
      this.reviewSpeech?.abort(); this.abort?.abort(); this.audio?.close(); this.audio = null;
      this.show(paused ? 'paused' : 'idle', detail);
    }
    fail(error, epoch) {
      if (!this.current(epoch)) return;
      this.activeTurn?.timeline?.finish('playback_error', error.code === 'VOICE_DEVICE_DISCONNECTED' ? 'device_disconnected' : 'request_error');
      if (this.io.recoverCapture && this.recovery) return this.recovery.fail(error);
      this.stop(false, '', { forget: false });
      this.show('error', error.message || 'Voice connection failed. Start again when ready.');
    }
  }

  // Last rung of the voice ladder: the device's own speech synthesis, cancelled like PCM playback.
  async function browserSpeechVoice(synth, profile, signal, localOnly) {
    const pick = () => speechLanguage.pickBrowserVoice(synth.getVoices(), profile, { localOnly });
    const existing = pick();
    if (existing || profile.language !== 'en' || signal.aborted) return existing;
    // Chrome can populate voices asynchronously. Never silently use a French voice for English.
    return new Promise(resolve => {
      let timer;
      const done = () => { clearTimeout(timer); synth.removeEventListener?.('voiceschanged', changed);
        signal.removeEventListener('abort', done); resolve(pick()); };
      const changed = () => { if (pick()) done(); };
      synth.addEventListener?.('voiceschanged', changed);
      signal.addEventListener('abort', done, { once: true }); timer = setTimeout(done, 1500);
      if (signal.aborted) done(); else changed();
    });
  }

  function speakWithBrowser({ text, language, localOnly = false }, signal, onScheduled) {
    const synth = root.speechSynthesis;
    if (!synth || signal.aborted) return Promise.resolve();
    const profile = speechLanguage.PROFILES?.[language === 'en' ? 'en' : 'fr'];
    const start = voice => {
      if (signal.aborted) return Promise.resolve();
      if ((language === 'en' || localOnly) && !voice) throw new Error(`No ${localOnly ? 'local ' : ''}${language === 'en' ? 'English' : 'French'} speech voice is available on this device. The complete answer remains on screen.`);
      return new Promise((resolve, reject) => {
        let started = false;
        const utterance = new root.SpeechSynthesisUtterance(language === 'fr' ? speechLanguage.frenchClockText(text) : text);
        utterance.lang = profile?.locale || (language === 'en' ? 'en-CA' : 'fr-CA');
        if (voice) utterance.voice = voice;
        const done = () => { signal.removeEventListener('abort', stop); resolve(); };
        const stop = () => { synth.cancel(); done(); };
        utterance.onstart = () => { started = true; onScheduled?.(); };
        utterance.onend = done; utterance.onerror = () => { signal.removeEventListener('abort', stop);
          reject(Object.assign(new Error('Browser speech could not complete.'), { playbackStarted: started })); };
        signal.addEventListener('abort', stop, { once: true });
        synth.speak(utterance);
      });
    };
    const voice = speechLanguage.pickBrowserVoice(synth.getVoices(), profile, { localOnly });
    return voice || language !== 'en' ? start(voice) : browserSpeechVoice(synth, profile, signal, localOnly).then(start);
  }

  async function openAudio(signal, onError = () => {}, options = {}) {
    const Context = root.AudioContext || root.webkitAudioContext;
    if (!root.isSecureContext || !Context || !root.navigator.mediaDevices?.getUserMedia) {
      throw new Error('Open AgentX over trusted HTTPS in a browser with microphone support.');
    }
    const settingsApi = root.AgentXVoiceSettings || (typeof module !== 'undefined' && module.exports ? require('./voice-settings') : null);
    const inputDeviceId = typeof options.inputDeviceId === 'string' ? options.inputDeviceId : settingsApi?.inputDevice(options.captureScope) || '';
    const context = new Context();
    const playbackHold = PlaybackHold ? new PlaybackHold(context) : null;
    // Replay retains twenty seconds; the submitted utterance is independent
    // and continues until the person pauses, including longer speech.
    const history = new AudioHistory(context.sampleRate, () => Date.now());
    let replayAbort, silenceGate = null;
    let stream, node, source, activePlay, activeSpeech, analyser, wave, spectrum, closed = false, captureEpoch = 0;
    const readSpeechSample = () => {
      const silent = { playing: false, amplitude: 0, brightness: 0 };
      if (closed || context.state !== 'running' || !analyser || !activeSpeech || activeSpeech.signal.aborted) return silent;
      analyser.getFloatTimeDomainData(wave);
      let energy = 0;
      for (let i = 0; i < wave.length; i++) energy += wave[i] * wave[i];
      const amplitude = Math.min(1, Math.sqrt(energy / wave.length));
      if (!Number.isFinite(amplitude) || amplitude < 0.00001) return silent;
      analyser.getFloatFrequencyData(spectrum);
      let weighted = 0, total = 0;
      for (let i = 1; i < spectrum.length; i++) {
        const weight = Number.isFinite(spectrum[i]) ? Math.pow(10, spectrum[i] / 20) : 0;
        weighted += weight * i; total += weight;
      }
      return { playing: true, amplitude, brightness: total ? Math.max(0, Math.min(1, weighted / total / (spectrum.length - 1))) : 0 };
    };
    const close = () => {
      if (closed) return;
      closed = true;
      replayAbort?.abort(); history.clear();
      context.onstatechange = null;
      signal.removeEventListener('abort', close);
      stream?.getTracks().forEach((track) => track.stop());
      if (node) { node.port.onmessage = null; node.disconnect(); }
      source?.disconnect();
      analyser?.disconnect();
      activePlay?.abort();
      context.close().catch(() => {});
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      if (!options.automatic) await context.resume();
      try {
        stream = await root.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}) } });
      } catch (error) {
        if (inputDeviceId && (error?.name === 'NotFoundError' || error?.name === 'OverconstrainedError' && (!error.constraint || error.constraint === 'deviceId'))) {
          throw Object.assign(new Error('The selected microphone is unavailable. Reconnect it, or choose and save another microphone in Voice workshop settings, then press Resume.'), { code: 'VOICE_SELECTED_DEVICE_UNAVAILABLE', cause: error });
        }
        throw error;
      }
      if (closed || signal.aborted) { stream.getTracks().forEach((track) => track.stop()); throw new Error('Microphone start cancelled.'); }
      if (options.automatic) {
        let resumeTimer;
        try {
          await Promise.race([context.resume(), new Promise((resolve, reject) => {
            resumeTimer = setTimeout(() => reject(Object.assign(new Error('Press the start button to allow sound on this device.'), { code: 'VOICE_AUTOPLAY_BLOCKED' })), 1500);
          })]);
        } finally { clearTimeout(resumeTimer); }
        if (closed || signal.aborted) throw new Error('Microphone start cancelled.');
      }
      stream.getAudioTracks().forEach((track) => {
        track.enabled = false;
        track.onended = () => { if (!closed) onError(Object.assign(new Error('Microphone disconnected. Reconnect it and press Start.'), { code: 'VOICE_DEVICE_DISCONNECTED' })); };
      });
      await context.audioWorklet.addModule(captureWorkletUrl);
      if (closed) throw new Error('Microphone start cancelled.');
      node = new root.AudioWorkletNode(context, 'nestor-capture', { numberOfInputs: 2 });
      source = context.createMediaStreamSource(stream);
      source.connect(node); node.connect(context.destination);
      if (options.observeSpeech === true) {
        analyser = context.createAnalyser();
        analyser.fftSize = 512; analyser.smoothingTimeConstant = 0;
        wave = new Float32Array(analyser.fftSize); spectrum = new Float32Array(analyser.frequencyBinCount);
        analyser.connect(context.destination);
      }
      context.onstatechange = () => {
        if (!closed && context.state !== 'running') onError(Object.assign(new Error('Audio paused by the browser. Press Start to resume.'), { code: 'VOICE_CONTEXT_PAUSED' }));
      };
      const capture = settingsApi?.normalize(options.capture || settingsApi.capture(options.captureScope))
        || { threshold: .015, minimumVoiceMs: MINIMUM_VOICE_MS, endSilenceMs: TURN_END_SILENCE_MS, interruptionSilenceMs: INTERRUPTION_END_SILENCE_MS };
      const endpoint = new Endpoint(context.sampleRate, capture.minimumVoiceMs, capture.endSilenceMs, capture.threshold), echo = new EchoGuard(context.sampleRate);
      const quiet = () => {
        ++captureEpoch; endpoint.reset(); node.port.onmessage = null;
        history.breakCapture();
        node.port.postMessage({ epoch: null });
        stream.getAudioTracks().forEach((track) => { track.enabled = false; });
      };
      const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
      const settle = playSignal => new Promise(resolve => {
        const finish = () => { clearTimeout(timer); playSignal?.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, 300);
        playSignal?.addEventListener('abort', finish, { once: true });
        if (playSignal?.aborted || closed) finish();
      });
      const play = async (bytes, playSignal, isReview = false, gain = null, { onScheduled, onSignalScheduled, onFirstBytes, onReceipt } = {}) => {
        if (!root.VoixAudio) throw new Error('The local speech player is unavailable.');
        const abort = new AbortController(); activePlay = abort;
        const cancel = () => abort.abort();
        playSignal.addEventListener('abort', cancel, { once: true });
        signal.addEventListener('abort', cancel, { once: true });
        if (closed || playSignal.aborted) cancel();
        let output;
        if (gain !== null) {
          output = context.createGain();
          output.gain.value = Number(gain) || 1;
          output.connect(context.destination);
          if (!isReview) output.connect(node, 0, 1);
        }
        const observed = analyser && !isReview && gain === null;
        if (observed) activeSpeech = abort;
        try {
          if (bytes?.browserSpeech) return await speakWithBrowser(bytes.browserSpeech, abort.signal, onScheduled);
          return await new root.VoixAudio.Player(!isReview && playbackHold ? playbackHold.playerContext : context, {
            destinations: output ? [output] : isReview ? [context.destination] : [observed ? analyser : context.destination, { node, input: 1 }],
            onMetrics: options.onPlaybackMetrics, onScheduled, onSignalScheduled, onFirstBytes, onReceipt,
          }).play(bytes, abort.signal, { rate: gain !== null ? 1 : options.playbackRate?.() || 1 });
        } finally {
          output?.disconnect();
          playSignal.removeEventListener('abort', cancel); signal.removeEventListener('abort', cancel);
          if (activePlay === abort) activePlay = null;
          if (activeSpeech === abort) activeSpeech = null;
        }
      };
      const freeze = (kind, maxSamples = context.sampleRate * 20) => history.freeze(kind, () => replayAbort?.abort(), maxSamples);
      return {
        close, quiet, deviceId: stream.getAudioTracks()[0]?.getSettings?.().deviceId || inputDeviceId,
        captureSettings: { ...capture }, canInterrupt: [true, 'all'].includes(stream.getAudioTracks()[0]?.getSettings?.().echoCancellation), deviceLabel: stream.getAudioTracks()[0]?.label || 'This device microphone',
        reviewStatus() {
          const last = history.last();
          return { id: last?.id, recentSeconds: Math.min(20, history.length / context.sampleRate), seconds: (last?.samples.length || 0) / context.sampleRate,
            capturedAt: last?.capturedAt, expiresAt: last?.expiresAt, stt: last?.stt, text: last?.text,
            rejectedMs: (last?.rejectedSamples || 0) / context.sampleRate * 1000, attempt: last?.attempt,
            sampleRate: context.sampleRate, echoCancellation: settings.echoCancellation,
            noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl };
        },
        reviewBlob() { const clip = history.last(); return clip ? wav(clip.samples, context.sampleRate) : null; },
        freezeReview(kind) { return kind === 'last' ? !!history.last() : !!freeze('microphone'); },
        clearReview() { replayAbort?.abort(); history.clear(); },
        recordTranscription(id, status, text, metadata) { history.transcription(id, status, text, metadata); },
        async playReview(playSignal) {
          const last = history.last();
          if (!last) return;
          quiet(); replayAbort?.abort();
          const abort = new AbortController(); replayAbort = abort;
          const cancel = () => abort.abort();
          playSignal.addEventListener('abort', cancel, { once: true });
          if (playSignal.aborted) abort.abort();
          try { await play(await wav(last.samples, context.sampleRate).arrayBuffer(), abort.signal, true); await settle(abort.signal); }
          finally { playSignal.removeEventListener('abort', cancel); if (replayAbort === abort) replayAbort = null; }
        },
        listen(onUtterance, onSpeech, { interruptible = false, replyStarted = null, progressive = false, onEarly = null, onEarlyCancel = null, onProbe = null } = {}) {
          if (closed) return;
          history.breakCapture();
          endpoint.reset(); echo.reset(); endpoint.minimumVoiceMs = capture.minimumVoiceMs;
          endpoint.endSilenceMs = interruptible ? capture.interruptionSilenceMs : capture.endSilenceMs;
          const earlyPauseMs = progressive ? 200 : EARLY_RECOGNITION_SILENCE_MS;
          endpoint.earlySilenceMs = !interruptible && onEarly && earlyPauseMs < capture.endSilenceMs ? earlyPauseMs : 0;
          endpoint.progressive = !interruptible && progressive;
          endpoint.probeMs = interruptible && onProbe ? INTERRUPTION_PROBE_MS : 0;
          const expected = ++captureEpoch;
          let speechOnsetAt;
          node.port.onmessage = ({ data }) => {
            if (closed || data.epoch !== expected || expected !== captureEpoch) return;
            if (silenceGate) {
              if (silenceGate.push(data.samples)) { silenceGate = null; endpoint.reset(); options.onCaptureRecovery({ state: 'ready' }); }
              return;
            }
            const prior = endpoint.speaking;
            const rejectedEcho = echo.isEcho(data.samples, data.reference);
            history.push(data.samples, data.time === undefined ? Date.now() : data.time * 1000, rejectedEcho);
            let utterance;
            try { utterance = endpoint.push(rejectedEcho ? new Float32Array(data.samples.length) : data.samples); }
            catch (error) {
              if (error.code === 'VOICE_CAPTURE_LIMIT' && typeof options.onCaptureRecovery === 'function') {
                endpoint.reset(); history.breakCapture(); echo.reset();
                silenceGate = new SilenceGate(context.sampleRate, capture.endSilenceMs, capture.threshold);
                options.onCaptureRecovery({ state: 'waiting-silence', code: error.code });
              } else { quiet(); onError(error); }
              return;
            }
            if (!prior && endpoint.speaking) {
              speechOnsetAt = root.performance?.now?.() ?? Date.now();
              // Words spoken while the model is thinking get the normal sentence pause.
              // Sample at onset so playback starting later cannot split that utterance.
              if (interruptible && replyStarted) endpoint.endSilenceMs = replyStarted() ? capture.interruptionSilenceMs : capture.endSilenceMs;
              onSpeech();
            }
            for (const event of endpoint.drain()) {
              if (event.type === 'early') onEarly?.(wav(event.samples, context.sampleRate), { id: event.id, progressive: event.progressive });
              else if (event.type === 'probe') onProbe?.(wav(event.samples, context.sampleRate));
              else onEarlyCancel?.(event.id);
            }
            if (utterance) {
              freeze('utterance', Math.min(utterance.length, context.sampleRate * 20)); quiet();
              onUtterance(wav(utterance, context.sampleRate), { audioMs: utterance.length / context.sampleRate * 1000, silenceMs: endpoint.completedSilenceMs ?? endpoint.endSilenceMs,
                earlyId: endpoint.completedEarlyId ?? null, speechOnsetAt, boundary: endpoint.completedBoundary });
            }
          };
          node.port.postMessage({ epoch: expected });
          stream.getAudioTracks().forEach((track) => { track.enabled = true; });
        },
        play, settle, readSpeechSample,
        ...(playbackHold ? { holdPlayback: () => playbackHold.hold(), resumePlayback: () => playbackHold.resume() } : {}),
        // Last microphone block's RMS (echo-rejected blocks read as silence), for the avatar.
        readInputLevel: () => (closed ? 0 : endpoint.level)
      };
    } catch (error) { close(); throw error; }
  }

  async function recording(sound, signal) {
    const response = await root.fetch(sound.url, { signal });
    if (!response.ok) throw new Error('This recording is unavailable. Try again with the play button.');
    return response.arrayBuffer();
  }

  const api = { WakeWindow, recording, AudioHistory, Endpoint, EchoGuard, wav, Conversation, openAudio, speakWithBrowser, isStopControl, isSubtitleArtifact, isSpokenEcho, holdingPhrase, HOLDING_DELAY_MS, INTERRUPTION_PROBE_MS, MAX_CAPTURE_BYTES, nextSpeechChunkLength };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.AgentXVoice = api; root.NestorConversation = api; }
})(typeof window === 'undefined' ? globalThis : window);
