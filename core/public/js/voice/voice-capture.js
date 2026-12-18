/* Microphone endpointing and bounded speculative recognition. No conversation writes. */
(function (root) {
  'use strict';
  // Bounded energy endpointing: retain a short lead-in, ignore brief clicks,
  // and finish after silence. This is not a wake-word or speaker recognizer.
  // A turn ends after one second of silence, so a spoken hesitation ("euh…")
  // does not cut the sentence; a barge-in over Nestor still ends quickly.
  const TURN_END_SILENCE_MS = 1000, INTERRUPTION_END_SILENCE_MS = 250;
  // A short reply must reach the same local speech decoder as an interruption.
  // Keep isolated clicks below 100 ms out; the server VAD still judges speech.
  const MINIMUM_VOICE_MS = 100;
  // Recognition starts halfway through that second, on what was said so far. If the
  // silence holds, its text is ready when the turn ends; if the person goes on, it is dropped.
  const EARLY_RECOGNITION_SILENCE_MS = 500;
  // Seven rolling previews in 15 seconds plus a possible end pause. Pauses
  // spend the same budget, even if the decoder immediately returns or declines.
  const MAX_EARLY_OFFERS = 8, ROLLING_SECONDS = 15, MAX_EARLY_SECONDS = 45;
  // Recognition measured warm for about a minute after it last ran, and slower after that.
  const RECOGNITION_WARM_INTERVAL_MS = 45000;
  // Match the transcription upload ceiling (32 MiB), leaving room for WAV
  // and multipart headers. Reaching it is an explicit error, never a partial turn.
  const MAX_CAPTURE_BYTES = 32 * 1024 * 1024 - 64 * 1024;
  function controlWords(text) {
    return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  const STANDBY_PHRASES = Object.freeze(['Dors Nestor', 'Bonne nuit Nestor', 'Bye-bye Nestor', 'Ciao Nestor', 'Au revoir Nestor']);
  // STT may join words, drop the silent s, spell « ciao » phonetically or write the
  // name as it does after « Hey » (see addressedText). The farewell may follow the
  // name, and a short opener or a closing « merci » may surround it. Match the whole
  // utterance: a longer sentence that only contains a farewell stays a request.
  const HEARD_NAME = 'nest(?:or|er|ore|a|o|ar)s?';
  const STANDBY_FAREWELL = '(?:dors?|bonne ?nuit|bye(?: ?bye)?|ciao|t?chao|au ?revoir)';
  const STANDBY_OPENER = '(?:ok|okay|bon|allez|merci)';
  const WAKE_CALL = '(?:eille|heille|hey|hei|he|eh|ey|oh|ah|yo)';
  const standbyControl = new RegExp('^(?:'
    + `(?:${STANDBY_OPENER} )?${STANDBY_FAREWELL} ?${HEARD_NAME}`
    + `|(?:(?:${STANDBY_OPENER}|${WAKE_CALL}) )?${HEARD_NAME} ${STANDBY_FAREWELL}`
    + ')(?: merci)?$');
  const speechLanguage = typeof module !== 'undefined' && module.exports ? require('./speech-language') : root.NestorSpeech;
  function standbyLanguage(preference, session) {
    return speechLanguage.explicitSpeechLanguage(preference) || session?.defaultLanguage;
  }
  function isStandbyControl(text, language) {
    const words = controlWords(text);
    // Ambiguous renderings of « dors » or « ciao » only count in French,
    // with the exact name and no extra words.
    return standbyControl.test(words)
      || (language === 'fr' && (words === 'dao nestor' || /^(?:daw|dog) ?nestor$/.test(words)));
  }

  // Keep the address at the front. Only short hesitations and a restarted
  // interjection may precede the name, never a preceding sentence or quote.
  const pause = String.raw`[\s,!?.:;…–—-]+`;
  const hesitation = '(?:euh|heu|hum|hm{1,3}|uh|um)';
  const wakePrefix = new RegExp(`^(?:${hesitation}${pause}){0,2}(?:`
    + `${WAKE_CALL}${pause}(?:(?:${WAKE_CALL}|${hesitation})${pause})?${HEARD_NAME}`
    + `|einestor|heynestor)(?:${pause}|$)`);
  // French recognition can write « Et » for « Hé ». A conjunction on its
  // own must never wake the mic. Require an explicit second-person request.
  const frenchRequest = /^et,?\s+nestor,?\s+(?=(?:(?:est[- ]ce que )?tu (?:peux|pourrais)|(?:peux|pourrais)[- ]tu) \p{L})/u;
  function addressedText(text) {
    const source = text.trim().normalize('NFC');
    const value = source.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const first = wakePrefix.exec(value) || frenchRequest.exec(value);
    if (!first) return null;
    // A repeated call in the same capture is one wake. Keep the original
    // request, including its accents, case and punctuation.
    let offset = first[0].length, next;
    while ((next = wakePrefix.exec(value.slice(offset)))) offset += next[0].length;
    return source.slice(offset).trim();
  }

  // Same transcript-prefix approach as native VoiX and the KidX voice prototype.
  // Recognition stays on local STT; only addressed speech enters the agent session.
  class WakeWindow {
    constructor(now = () => root.performance?.now?.() ?? Date.now()) { this.now = now; this.arm(); }
    active() { return this.now() < this.until; }
    arm() { this.until = 0; this.pending = null; }
    extend() { this.until = Infinity; }
    record(mode, onsetAt) { this.pending = { mode, onsetAt, recognizedAt: this.now() }; }
    take() { const wake = this.pending; this.pending = null; return wake; }
    static standalone(text) { return addressedText(text) === ''; }
    accept(text, followup = this.active(), language) {
      if (isStandbyControl(text, language)) {
        this.arm(); return { text: '', activated: false, standby: true };
      }
      const remainder = addressedText(text);
      if (remainder !== null) { this.extend(); return { text: remainder, activated: true }; }
      return { text: followup ? text.trim() : '', activated: false };
    }
  }

  class Endpoint {
    constructor(rate, minimumVoiceMs = MINIMUM_VOICE_MS, endSilenceMs = TURN_END_SILENCE_MS, threshold = .015) { this.threshold = threshold; this.rate = rate; this.minimumVoiceMs = minimumVoiceMs; this.endSilenceMs = endSilenceMs; this.maxSamples = MAX_CAPTURE_BYTES / 2; this.reset(); }
    reset() {
      this.frames = []; this.preRoll = []; this.preSamples = 0;
      this.voiceSamples = 0; this.silenceSamples = 0; this.belowOnsetSamples = 0; this.total = 0;
      this.onsetGap = 0;
      this.sinceSustained = 0; this.resumeSamples = 0;
      this.speaking = false;
      this.level = 0; this.backgroundLevel = null;
      this.earlyId = null; this.earlyTaken = false; this.events = [];
      this.earlyOffers = 0; this.pauseOffers = 0;
      this.heard = 0; this.probed = false;
      this.lastSpeechSample = 0; this.offeredSpeechSample = -1; this.lastSnapshotSample = 0;
    }
    // What happened since the last call: `{ type: 'early', id, samples }` when a pause is
    // long enough to start recognition, `{ type: 'resumed', id }` when speech went on after it.
    drain() { const events = this.events; this.events = []; return events; }
    offerEarly(voiced) {
      // Check before joining the frames. Serial HTTP alone still allows a
      // growing recording to be copied and uploaded at every short pause.
      if (this.offeredSpeechSample === this.lastSpeechSample || this.earlyOffers >= MAX_EARLY_OFFERS
        || this.lastSnapshotSample > this.rate * ROLLING_SECONDS || this.total > this.rate * MAX_EARLY_SECONDS) return false;
      if (voiced) {
        if (!this.progressive || this.total > this.rate * ROLLING_SECONDS
          || this.total - this.lastSnapshotSample < this.rate * 2 || (this.standby && this.earlyOffers)) return false;
      } else {
        // Before wake, keep the first fast pause and allow one correction
        // on a clearer break. Resumed audio always invalidates stale text.
        if (!this.earlySilenceMs || (this.standby && this.pauseOffers >= 2)) return false;
        const pauseMs = this.standby && this.pauseOffers
          ? Math.max(this.earlySilenceMs, EARLY_RECOGNITION_SILENCE_MS) : this.earlySilenceMs;
        if (pauseMs >= this.endSilenceMs || this.silenceSamples < this.rate * pauseMs / 1000) return false;
        this.pauseOffers++;
      }
      this.earlyOffers++;
      this.offeredSpeechSample = this.lastSpeechSample; this.lastSnapshotSample = this.total;
      return true;
    }
    push(samples) {
      const energy = Math.sqrt(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
      this.level = energy;
      let voiced = energy >= this.threshold;
      if (!voiced && Number.isFinite(energy)) {
        // Once a turn has started, a softer syllable can invalidate an early
        // transcript. Require a rise above recent room tone as well as half
        // the onset level. A steady hum then settles back into silence.
        const background = this.backgroundLevel ?? (this.speaking ? 0 : energy);
        voiced = this.speaking && energy >= this.threshold / 2 && energy > background * Math.SQRT2;
        const weight = 1 - Math.exp(-samples.length / (this.rate * .25));
        this.backgroundLevel = background + weight * (energy - background);
      }
      if (!this.speaking) {
        this.preRoll.push(samples); this.preSamples += samples.length;
        while (this.preSamples > this.rate * 0.35 && this.preRoll.length > 1) {
          this.preSamples -= this.preRoll.shift().length;
        }
        if (voiced) { this.voiceSamples += samples.length; this.onsetGap = 0; }
        else {
          this.onsetGap += samples.length;
          // Brief unvoiced consonants must not restart the onset detector.
          if (this.onsetGap > this.rate * 0.08) this.voiceSamples = 0;
        }
        if (this.voiceSamples < this.rate * this.minimumVoiceMs / 1000) return null;
        this.speaking = true;
        this.frames = this.preRoll; this.total = this.preSamples; this.lastSpeechSample = this.total;
        this.preRoll = []; this.preSamples = 0;
        return null;
      }
      if (this.total + samples.length > this.maxSamples) {
        throw Object.assign(new Error('This utterance is longer than the accepted size. Pause between ideas, then turn the microphone back on. No partial message was sent.'), { code: 'VOICE_CAPTURE_LIMIT' });
      }
      this.frames.push(samples); this.total += samples.length; this.heard += samples.length;
      // Once there is a clear pause, a single loud frame (dishes, keys)
      // must not restart a whole silence window. Keep every frame for STT
      // and invalidate old snapshots immediately, even on an isolated sound.
      if (this.progressive) {
        if (this.silenceSamples >= this.rate * .06) this.resumeSamples = 0;
        if (voiced) this.resumeSamples += samples.length;
        const resumed = this.resumeSamples >= this.rate * Math.min(this.minimumVoiceMs, 80) / 1000;
        this.sinceSustained = voiced && (this.sinceSustained < this.rate * .16 || resumed)
          ? 0 : this.sinceSustained + samples.length;
      }
      this.silenceSamples = voiced ? 0 : this.silenceSamples + samples.length;
      this.belowOnsetSamples = energy >= this.threshold ? 0 : this.belowOnsetSamples + samples.length;
      if (voiced) this.lastSpeechSample = this.total;
      if (voiced && this.earlyId !== null) { this.events.push({ type: 'resumed', id: this.earlyId }); this.earlyId = null; }
      const join = () => {
        const joined = new Float32Array(this.total);
        let offset = 0;
        for (const frame of this.frames) { joined.set(frame, offset); offset += frame.length; }
        return joined;
      };
      // `{ type: 'probe', samples }` once, when the sound has gone on for `probeMs`.
      if (this.probeMs && !this.probed && this.heard >= this.rate * this.probeMs / 1000) {
        this.probed = true; this.events.push({ type: 'probe', samples: join() });
      }
      // Pulsing room noise can look like soft syllables indefinitely. Allow
      // one extra silence window after the last full-level speech.
      const silenceLimit = this.rate * this.endSilenceMs / 1000;
      // A word starting just before the deadline can still qualify. Never cut
      // while a candidate is sounding or during its short consonant gaps.
      const transientLimit = this.progressive && this.sinceSustained >= silenceLimit && this.silenceSamples >= this.rate * .12;
      if (!transientLimit && this.silenceSamples < silenceLimit && this.belowOnsetSamples < 2 * silenceLimit) {
        if (this.offerEarly(voiced)) {
          this.earlyId = this.earlySeq = (this.earlySeq || 0) + 1;
          this.events.push({ type: 'early', id: this.earlyId, samples: join(), progressive: !!this.progressive,
            speechSample: this.lastSpeechSample });
        }
        return null;
      }
      const result = join(), completedSilenceMs = this.silenceSamples / this.rate * 1000;
      // The pause that started recognition ran to the end of the turn: that text is the turn's.
      const completedEarlyId = this.offeredSpeechSample === this.lastSpeechSample ? this.earlyId : null, pending = this.events, sequence = this.earlySeq;
      const reason = this.silenceSamples >= silenceLimit ? 'silence' : transientLimit ? 'transient_tail_limit' : 'soft_tail_limit';
      const boundary = { reason, ...(reason === 'transient_tail_limit' && { sinceSustainedMs: this.sinceSustained / this.rate * 1000 }),
        sinceFullLevelMs: this.belowOnsetSamples / this.rate * 1000 };
      this.reset();
      this.completedBoundary = boundary;
      this.completedSilenceMs = completedSilenceMs; this.completedEarlyId = completedEarlyId; this.events = pending; this.earlySeq = sequence;
      return result;
    }
  }


  // No audio is retained while waiting for a real, contiguous quiet interval.
  class SilenceGate {
    constructor(rate, silenceMs, threshold) { this.required = rate * silenceMs / 1000; this.threshold = threshold; this.quietSamples = 0; }
    push(samples) {
      const level = Math.sqrt(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
      this.quietSamples = Number.isFinite(level) && level < this.threshold ? Math.min(this.required, this.quietSamples + samples.length) : 0;
      return this.quietSamples >= this.required;
    }
  }

  // One HTTP recognizer at a time, plus the latest waiting snapshot. Invalidating
  // coverage never starts a replacement beside an unfinished native decode.
  class SpeculativeRecognition {
    constructor(transcribe) { this.transcribe = transcribe; this.active = null; this.pending = null; this.current = null; }
    offer(blob, language, signal, info = {}) {
      this.invalidate();
      if (signal.aborted) return null;
      let resolve;
      const item = { ...info, bytes: blob.size, blob, language, signal, abort: new AbortController(),
        result: new Promise(done => { resolve = done; }), resolve: value => resolve(value) };
      item.cancel = () => { item.abort.abort(); item.resolve(null); if (this.pending === item) this.pending = null; };
      signal.addEventListener('abort', item.cancel, { once: true });
      this.current = item; this.pending = item; this.pump();
      return item;
    }
    invalidate(id) {
      const item = this.current;
      if (!item || id !== undefined && item.id !== id) return;
      this.current = null; item.resolve(null);
      if (this.pending === item) { this.pending = null; item.signal.removeEventListener('abort', item.cancel); item.blob = null; }
    }
    pump() {
      if (this.active || !this.pending) return;
      const item = this.active = this.pending; this.pending = null;
      let request;
      try { request = this.transcribe(item.blob, item.language, item.abort.signal); } catch { request = null; }
      item.blob = null;
      Promise.resolve(request).then(value => item.resolve(value ? { value } : null), () => item.resolve(null))
        .finally(() => { item.signal.removeEventListener('abort', item.cancel); this.active = null; this.pump(); });
    }
    reset() {
      this.invalidate();
      this.active?.cancel();
    }
  }
  function isStopControl(text) {
    const command = '(?:stop(?: talking)?|arrete(?: de parler| toi)?|tais toi|silence)';
    return new RegExp('^(?:(?:ok|okay) )?(?:nestor )?' + command + '(?: nestor)?(?: ' + command + '(?: nestor)?)*$').test(controlWords(text));
  }

  // Only complete subtitle credits known to be invented from noise. Do not
  // reject short replies, digits, thanks, or requests mentioning these credits.
  // Fold accents, punctuation and spacing, including ST-501 and S.T. 501.
  function isSubtitleArtifact(text) {
    const value = String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
    return /^(?:sous(?:titrage|titres?)(?:st501|(?:societe)?radiocanada))+$/.test(value);
  }

  const api = { STANDBY_PHRASES, WakeWindow, addressedText, controlWords, isStopControl, standbyLanguage, isStandbyControl, isSubtitleArtifact, Endpoint, SilenceGate, SpeculativeRecognition, TURN_END_SILENCE_MS, INTERRUPTION_END_SILENCE_MS,
    MINIMUM_VOICE_MS, EARLY_RECOGNITION_SILENCE_MS, RECOGNITION_WARM_INTERVAL_MS, MAX_CAPTURE_BYTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AgentXVoiceCapture = api;
})(typeof window === 'undefined' ? globalThis : window);
