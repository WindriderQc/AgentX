'use strict';

const { normalizeRecognition, playbackEvidence, captureEvidence, MARKS, MEASURES, MAX_OFFSET_MS } = require('../../../public/js/voice/voice-timeline');

// A voice turn's browser timeline: offsets in ms from the moment the end of the
// person's speech was decided. A surface stores only these known marks, as
// bounded whole numbers, on the turn it recorded.

function normalizeVoiceTimings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const timings = {};
  for (const mark of MARKS) {
    const value = input[mark];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_OFFSET_MS) return null;
    timings[mark] = Math.round(value);
  }
  if (!Object.keys(timings).length) return null;
  // A measure alone is not a timeline; an unusable one is dropped, never fatal.
  for (const measure of MEASURES) {
    const value = input[measure];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_OFFSET_MS) timings[measure] = Math.round(value);
  }
  const recognition = normalizeRecognition(input.recognition);
  return { ...timings, interrupted: input.interrupted === true, ...(recognition && { recognition }),
    ...captureEvidence(input), ...playbackEvidence(input) };
}

// Only Core's canonical kind identifies the audio as an ordinary conversation reply.
function publicVoiceTimings(timings, responseKind) {
  if (!timings.wake) return timings;
  const wakeReply = { origin: 'browser_vad_onset', end: 'browser_first_signal_output_estimate' };
  if (responseKind !== 'conversation_reply') wakeReply.status = responseKind ? 'other_response' : 'unclassified';
  else if (!Number.isFinite(timings.wake.onsetToEndpointMs)) wakeReply.status = 'onset_unobserved';
  else if (!Number.isFinite(timings.firstSignalOutput)) wakeReply.status = 'output_unobserved';
  else {
    wakeReply.status = 'estimated';
    wakeReply.ms = timings.wake.onsetToEndpointMs + timings.firstSignalOutput;
  }
  return { ...timings, wakeReply };
}

module.exports = { normalizeVoiceTimings, publicVoiceTimings, MARKS, MEASURES, MAX_OFFSET_MS };
