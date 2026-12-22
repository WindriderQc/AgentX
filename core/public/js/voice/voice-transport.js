/* The browser contract with Core's VoiX proxy. Surfaces own their turn and fallback policies. */
(function (root) {
  'use strict';

  function create({ env = root, fetchImpl = (...args) => env.fetch(...args), onUpstream = () => {}, recognitionSource, videoPlayer } = {}) {
    const post = (url, options) => fetchImpl(url, { method: 'POST', credentials: 'same-origin', ...options });

    function upstreamOf(response, channel) {
      const value = response.headers.get('X-Voix-Upstream');
      if (value === 'primary' || value === 'fallback' || (channel === 'stt' && value === 'stt-fallback')) {
        onUpstream(value, channel);
        return value;
      }
    }

    async function transcribe(blob, language, signal, source = recognitionSource) {
      const body = new env.FormData();
      body.append('file', blob, 'speech.wav');
      body.append('language', env.NestorSpeech.transcriptionLanguage(language));
      const headers = source ? { 'X-AgentX-Recognition': source } : {};
      if (videoPlayer?.()) headers['X-AgentX-Recognition-Context'] = 'video_player';
      const response = await post('/api/voix/transcribe', { body, signal, headers });
      const raw = await response.text();
      if (signal?.aborted) throw signal.reason || new DOMException('Cancelled', 'AbortError');
      let payload;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      if (!response.ok || payload?.status === 'error' || payload?.ok === false) {
        const retryAfter = response.headers.get('Retry-After');
        const seconds = Number(retryAfter);
        throw Object.assign(new Error(payload?.message || payload?.error?.message || (typeof payload?.error === 'string' && payload.error) || (!payload && raw) || `Recognition failed (${response.status}).`), {
          status: response.status, ...(payload?.code && { code: payload.code }), retryAfter,
          retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
        });
      }
      if (payload === null) throw new Error('Invalid transcription response.');
      const value = payload.data ?? payload;
      const usedUpstream = upstreamOf(response, 'stt');
      return { ...(typeof value === 'string' ? { text: value } : value), ...(usedUpstream && { usedUpstream }) };
    }

    async function requestSpeech({ text, language, choice }, signal) {
      const response = await post('/api/voix/synthesize/stream', {
        signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language, tts_provider: choice.provider, voice: choice.voice || '', native_defaults: choice.native_defaults === true })
      });
      if (!signal?.aborted) upstreamOf(response, 'tts');
      return response;
    }

    return { transcribe, requestSpeech, warm: signal => post('/api/voix/warm', { signal }) };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentXVoiceTransport = api;
})(typeof window === 'undefined' ? globalThis : window);
