/* Conversation notice while Core relays speech through the backup VoiX host. */
(function (root) {
  'use strict';
  const BACKUP_NOTICE = 'Backup voice (main server unavailable): slower replies.';

  // A synthesis header must not clear a recognition outage. A late initial
  // status request must not overwrite newer observations from either lane.
  function observe(previous, state, channel) {
    if (typeof state !== 'string') return { ...state, ...previous };
    const next = { ...previous };
    if (state !== 'stt-fallback') next.active = state;
    if (channel === 'stt') next.stt = { active: state };
    return next;
  }

  // Accepts an X-Voix-Upstream header value or a GET /api/voix/upstream payload.
  function upstreamNotice(state, language) {
    const active = typeof state === 'string' ? state : state?.active;
    const speech = String(active || '').trim().toLowerCase() === 'fallback' ? BACKUP_NOTICE : '';
    if (active !== 'stt-fallback' && state?.stt?.active !== 'stt-fallback') return speech;
    const recognition = language === 'fr' ? 'Reconnaissance vocale de secours. La transcription peut prendre plus de temps.'
      : 'Backup speech recognition. Transcription may take longer.';
    return [speech, recognition].filter(Boolean).join(' ');
  }

  // The voice-choice ladder notice and the backup notice can both apply.
  function composeNotice(ladderText, upstreamState, language) {
    return [ladderText, upstreamNotice(upstreamState, language)].filter(Boolean).join(' ');
  }

  const api = { BACKUP_NOTICE, observe, upstreamNotice, composeNotice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NestorVoixUpstream = api;
})(typeof window === 'undefined' ? globalThis : window);
