/* Timeline of one voice turn: offsets in ms from the moment the end of the
   person's speech was decided. Browser timing, not an acoustic measurement. */
(function (root) {
  'use strict';
  const MARKS = Object.freeze(['sttDone', 'requestSent', 'firstDelta', 'holdingPhrase', 'holdingEnd', 'firstAudio',
    'firstFrameScheduled', 'firstSignalScheduled', 'firstClause', 'ttsRequested', 'ttsReady', 'firstAudioBytes', 'firstSignalOutput', 'clipRequested', 'clipStarted', 'clipEnded']);
  const OUTCOMES = Object.freeze(['completed', 'user_paused', 'interrupted', 'playback_error']);
  const STOP_REASONS = Object.freeze(['user_pause', 'barge_in', 'spoken_stop', 'button_stop', 'suspended', 'session_ended', 'request_error', 'synthesis_error', 'playback_error', 'clip_error', 'device_disconnected']);
  const MAX_OFFSET_MS = 10 * 60 * 1000;
  const duration = ms => Number.isFinite(ms) && ms >= 0 && ms <= MAX_OFFSET_MS;
  function captureEvidence(input) {
    const evidence = {}, wake = input.wake, boundary = input.boundary;
    if (['silence', 'soft_tail_limit', 'transient_tail_limit'].includes(boundary?.reason) && duration(boundary.sinceFullLevelMs)) {
      evidence.boundary = { reason: boundary.reason, sinceFullLevelMs: Math.round(boundary.sinceFullLevelMs) };
      if (boundary.reason === 'transient_tail_limit' && duration(boundary.sinceSustainedMs)) {
        evidence.boundary.sinceSustainedMs = Math.round(boundary.sinceSustainedMs);
      }
    }
    const written = input.transcriptTiming;
    if (duration(written?.onsetToEndpointMs)) {
      const { onsetToEndpointMs, onsetToDraftMs, onsetToFinalMs } = written;
      evidence.transcriptTiming = { onsetToEndpointMs: Math.round(onsetToEndpointMs) };
      if (duration(onsetToDraftMs) && onsetToDraftMs <= onsetToEndpointMs)
        evidence.transcriptTiming.onsetToDraftMs = Math.round(onsetToDraftMs);
      if (duration(onsetToFinalMs) && onsetToFinalMs >= onsetToEndpointMs)
        evidence.transcriptTiming.onsetToFinalMs = Math.round(onsetToFinalMs);
    }
    if (['separate', 'joined'].includes(wake?.mode)) {
      evidence.wake = { mode: wake.mode };
      if (duration(wake.onsetToEndpointMs)) {
        evidence.wake.onsetToEndpointMs = Math.round(wake.onsetToEndpointMs);
        if (duration(wake.onsetToRecognitionMs)) evidence.wake.onsetToRecognitionMs = Math.round(wake.onsetToRecognitionMs);
        if (wake.mode === 'separate' && duration(wake.onsetToAckSignalScheduledMs) && wake.onsetToAckSignalScheduledMs <= wake.onsetToEndpointMs)
          evidence.wake.onsetToAckSignalScheduledMs = Math.round(wake.onsetToAckSignalScheduledMs);
      }
    }
    return evidence;
  }
  const clipId = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
  const MAX_SEGMENTS = 4096;
  const previousReply = new WeakMap();
  function playbackCounts(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const { replySegments, repeatedReplySegments, noticeSegments } = input;
    if (![replySegments, repeatedReplySegments, noticeSegments].every(n => Number.isInteger(n) && n >= 0 && n <= MAX_SEGMENTS)) return;
    if ((!replySegments && !noticeSegments) || repeatedReplySegments > Math.max(0, replySegments - 1)) return;
    return { replySegments, repeatedReplySegments, noticeSegments };
  }
  function playbackEvidence(input = {}, marks = input) {
    const counts = playbackCounts(input.playbackCounts);
    const consistent = counts && Boolean(counts.replySegments) === duration(marks.firstSignalScheduled);
    return { ...(consistent && { playbackCounts: counts }),
      ...([...OUTCOMES, 'failed'].includes(input.playbackOutcome) && { playbackOutcome: input.playbackOutcome }),
      ...(STOP_REASONS.includes(input.stopReason) && { stopReason: input.stopReason }),
      ...(Number.isInteger(input.repairFragments) && input.repairFragments >= 1 && input.repairFragments <= 4 && { repairFragments: input.repairFragments }),
      ...(Array.isArray(input.repairRecognitionIds) && input.repairRecognitionIds.length <= 4 && { repairRecognitionIds: input.repairRecognitionIds.filter(id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) }),
      ...(clipId(input.clipId) && { clipId: input.clipId }),
      ...(OUTCOMES.includes(input.clipOutcome) && { clipOutcome: input.clipOutcome }) };
  }
  // Durations in ms that explain the marks: the silence waited before the end of
  // speech was decided, the length of the captured clip, and the recognition time
  // the speech service reports (the rest of `sttDone` is upload and transport).
  const MEASURES = Object.freeze(['silenceMs', 'audioMs', 'sttServer', 'outputLatencyMs', 'playbackQueueMs']);

  // Content-free evidence only. The browser and Core use the same boundary;
  // decoder scores are diagnostics, never a confidence that the words are right.
  function normalizeRecognition(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    const evidence = {};
    if (typeof input.recognitionId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.recognitionId)) evidence.recognitionId = input.recognitionId;
    if (input.schema === 1) {
      const choices = { requestedLanguage: ['fr', 'en', 'auto', 'fr-en'], languageSource: ['requested', 'detected', 'constrained'],
        device: ['cpu', 'cuda'], computeType: ['float32', 'float16', 'int8', 'int8_float16', 'int8_float32', 'bfloat16', 'int8_bfloat16'] };
      for (const [key, allowed] of Object.entries(choices)) if (allowed.includes(input[key])) evidence[key] = input[key];
      if (typeof input.decodedLanguage === 'string' && /^[a-z]{2,3}$/.test(input.decodedLanguage)) evidence.decodedLanguage = input.decodedLanguage;
      for (const [key, low, high] of [['audioSeconds', 0, 86400], ['speechSeconds', 0, 86400], ['queueMs', 0, 3600000],
        ['decodeMs', 0, 3600000], ['segments', 0, 100000], ['avgLogProbability', -100, 0],
        ['maxNoSpeechProbability', 0, 1], ['maxCompressionRatio', 0, 100]]) {
        const value = input[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high
            && (key !== 'segments' || Number.isInteger(value))) evidence[key] = value;
      }
      if (typeof input.normalizationChanged === 'boolean') evidence.normalizationChanged = input.normalizationChanged;
    }
    if (!Object.keys(evidence).length) return undefined;
    if (['early', 'progressive', 'complete'].includes(input.mode)) evidence.mode = input.mode;
    for (const key of ['submittedBytes', 'captureBytes']) {
      if (Number.isInteger(input[key]) && input[key] >= 0 && input[key] <= 32 * 1024 * 1024) evidence[key] = input[key];
    }
    return { schema: 1, ...evidence };
  }

  // Consecutive observations on the browser clock, not GPU execution durations.
  // Missing or reversed observations stay unknown; filler never completes a reply.
  function summarizeTimings(input = {}) {
    const span = (a, b) => Number.isFinite(input[a]) && Number.isFinite(input[b]) && input[b] >= input[a]
      ? Math.round(input[b] - input[a]) : undefined;
    const values = {
      endpointMs: input.silenceMs, recognitionRemainingMs: input.sttDone,
      dispatchMs: span('sttDone', 'requestSent'), replyTextMs: span('requestSent', 'firstDelta'),
      sentenceMs: span('firstDelta', 'firstClause'), synthesisQueueMs: span('firstClause', 'ttsRequested'),
      synthesisHeadersMs: span('ttsRequested', 'ttsReady'), audioTransportMs: span('ttsReady', 'firstAudioBytes'),
      audioSchedulingMs: span('firstAudioBytes', 'firstSignalScheduled'),
      outputEstimateMs: span('firstSignalScheduled', 'firstSignalOutput'),
      replyEstimateMs: Number.isFinite(input.silenceMs) && Number.isFinite(input.firstSignalOutput)
        ? input.silenceMs + input.firstSignalOutput : undefined
    };
    return Object.fromEntries(Object.entries(values).filter(([, value]) => Number.isFinite(value) && value >= 0));
  }

  // A decoder can return a filesystem path. A single repository namespace can
  // also be a relative directory, so expose only the model component in that case.
  function modelLabel(value) {
    if (typeof value !== 'string' || value.length > 160 || !/^[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)?$/i.test(value)) return;
    return value.split('/').pop();
  }
  function equipmentReceipt(input = {}) {
    const result = {}, model = modelLabel(input.sttModel), mode = input.recognitionMode || input.recognition?.mode;
    if (model) result.sttModel = model;
    if (['complete','early','progressive'].includes(mode)) result.recognitionMode = mode;
    const provider = input.ttsProvider, voice = input.ttsVoice;
    if (typeof provider === 'string' && /^[a-z0-9][\w.-]{0,39}$/i.test(provider)) result.ttsProvider = provider;
    // Display names and weighted blends are both valid VoiX voice identifiers.
    if (typeof voice === 'string' && voice.length <= 120 && (/^[\p{L}\d][\p{L}\p{M}\d .,'’()_-]*$/u.test(voice)
      || (!/^[a-z][a-z\d+.-]*:/i.test(voice) && /^[a-z0-9_]+(?::\d+(?:\.\d+)?)?(?:\+[a-z0-9_]+(?::\d+(?:\.\d+)?)?)*$/i.test(voice)))) result.ttsVoice = voice;
    if (['fr','en'].includes(input.ttsLanguage)) result.ttsLanguage = input.ttsLanguage;
    return result;
  }

  // Both the launching chat and a profile test compare the same observed browser spans.
  function comparisonReceipt(input = {}) {
    const spans = summarizeTimings(input);
    const values = { ...spans, firstSignalMs: spans.replyEstimateMs, firstVoiceTextMs: spans.replyTextMs,
      silenceMs: spans.endpointMs, sttMs: input.sttServer, ttsMs: spans.synthesisHeadersMs };
    const metrics = Object.fromEntries(Object.entries(values).filter(([,value]) => duration(value)));
    const { playbackOutcome } = playbackEvidence(input);
    return { metrics, ...equipmentReceipt(input), ...(playbackOutcome && { playbackOutcome }) };
  }

  class VoiceTimeline {
    constructor(now = () => root.performance?.now?.() ?? Date.now()) { this.now = now; this.origin = now(); this.marks = {}; this.measures = {}; this.sent = false; this.lastSent = null; this.queued = null; this.reporting = Promise.resolve(); this.playbackOutcome = null; }
    // Only the first occurrence of a mark counts.
    mark(name, aheadMs = 0) {
      if (this.playbackOutcome && name !== 'clipEnded') return;
      if (MARKS.includes(name) && this.marks[name] === undefined && Number.isFinite(aheadMs) && aheadMs >= 0 && aheadMs <= 600000)
        this.marks[name] = Math.max(0, Math.round(this.now() - this.origin + aheadMs));
    }
    // A reported duration; anything that is not a finite, non-negative number is ignored.
    measure(name, value) {
      if (MEASURES.includes(name) && typeof value === 'number' && Number.isFinite(value) && value >= 0) this.measures[name] = Math.round(value);
    }
    // Absolute times stay on this page. The turn stores offsets on the same browser clock.
    bindTranscript(onsetAt, draftAt) {
      if (!Number.isFinite(onsetAt) || !duration(this.origin - onsetAt)) return;
      this.transcriptTiming = { onsetToEndpointMs: this.origin - onsetAt };
      if (Number.isFinite(draftAt)) this.transcriptTiming.onsetToDraftMs = draftAt - onsetAt;
    }
    transcriptWritten() {
      const timing = this.transcriptTiming;
      if (timing) timing.onsetToFinalMs ??= timing.onsetToEndpointMs + (this.now() - this.origin);
    }
    bindWake({ mode, onsetAt, recognizedAt, ackSignalAt }) {
      this.wake = { mode };
      if (Number.isFinite(onsetAt)) {
        this.wake.onsetToEndpointMs = this.origin - onsetAt;
        this.wake.onsetToRecognitionMs = recognizedAt - onsetAt;
        if (Number.isFinite(ackSignalAt)) this.wake.onsetToAckSignalScheduledMs = ackSignalAt - onsetAt;
      }
    }
    transcription(result, capture) {
      this.sttModel = modelLabel(result?.effectiveModel || result?.model);
      this.recognition = normalizeRecognition({ ...result?.recognition, recognitionId: result?.recognitionId, ...capture });
    }
    scheduledVoice(meta) {
      if (this.speech) return;
      this.speech = equipmentReceipt({ ttsProvider: meta?.provider, ttsVoice: meta?.voice, ttsLanguage: meta?.language });
    }
    // Called once per segment with nonzero PCM. Only the first reply signal
    // triggers an early write. The terminal snapshot carries the final counts.
    recordSegmentSignal(text, notice, estimate) {
      if (this.playbackOutcome) return false;
      const counts = this.playbackCounts ??= { replySegments: 0, repeatedReplySegments: 0, noticeSegments: 0 };
      if (notice) {
        previousReply.delete(this);
        counts.noticeSegments = Math.min(MAX_SEGMENTS, counts.noticeSegments + 1);
        return false;
      }
      if (counts.replySegments >= MAX_SEGMENTS) return false;
      counts.replySegments++;
      // Keep one significant segment only in page memory, outside the receipt.
      const segment = text.trim().replace(/\s+/g, ' ');
      if (previousReply.get(this) === segment) counts.repeatedReplySegments++;
      if (segment.split(' ').filter(word => /[\p{L}\p{N}]/u.test(word)).length >= 5) previousReply.set(this, segment);
      else previousReply.delete(this);
      if (counts.replySegments !== 1) return false;
      this.mark('firstSignalScheduled');
      if (Number.isFinite(estimate?.aheadMs)) {
        this.mark('firstSignalOutput', estimate.aheadMs);
        this.measure('outputLatencyMs', estimate.outputLatencyMs);
        this.measure('playbackQueueMs', estimate.queueMs);
      }
      return true;
    }
    planClip(id) { if (this.playbackOutcome) return; if (clipId(id) && !this.clipId) { this.clipId = id; this.mark('clipRequested'); } }
    completeClip() { if (this.clipId && !this.clipOutcome) { this.mark('clipEnded'); this.clipOutcome = 'completed'; } }
    finish(outcome, reason) {
      if (!OUTCOMES.includes(outcome) || this.playbackOutcome) return;
      previousReply.delete(this);
      this.playbackOutcome = outcome; if (STOP_REASONS.includes(reason)) this.stopReason = reason;
      if (this.clipId && !this.clipOutcome) { this.clipOutcome = outcome; if (this.marks.clipStarted !== undefined) this.mark('clipEnded'); }
    }
    values(interrupted = false) { return { ...this.marks, ...this.measures, interrupted: interrupted === true,
      ...(this.sttModel && { sttModel: this.sttModel }), ...this.speech,
      ...(this.recognition && { recognition: { ...this.recognition } }),
      ...captureEvidence(this), ...playbackEvidence(this, this.marks) }; }
    // Serialize changed snapshots: late completion/interruption must not be
    // lost after first scheduling, and an earlier response cannot overwrite it.
    async report(send, interrupted = () => false, ended = Promise.resolve()) {
      if (typeof send !== 'function' || this.marks.requestSent === undefined) return;
      const values = this.values(interrupted()), fingerprint = JSON.stringify(values);
      if (this.queued === fingerprint) return this.reporting;
      this.queued = fingerprint;
      this.reporting = this.reporting.then(async () => {
        const key = fingerprint;
        if (key === this.lastSent) return;
        this.sent = true;
        try {
          const receipt = await send(values); this.lastSent = key;
          if (receipt?.pending) {
            await ended;
            const latest = this.values(interrupted()); await send(latest); this.lastSent = JSON.stringify(latest);
          }
        } catch { /* a measurement never fails or delays a conversation */ }
      });
      return this.reporting;
    }
  }

  const api = { VoiceTimeline, MAX_OFFSET_MS, captureEvidence, OUTCOMES, STOP_REASONS, playbackEvidence, MARKS, MEASURES, normalizeRecognition, summarizeTimings, equipmentReceipt, comparisonReceipt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AgentXVoiceTimeline = api;
})(typeof window === 'undefined' ? globalThis : window);
