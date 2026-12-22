'use strict';

// Only the shipped French examples supply recognition hints. Keep guide order
// and leave out numerical arguments, labels and user-defined shortcuts.
const playerExamples = require('../../../public/js/voice/video-player-examples').fr;
const playerWords = playerExamples.flatMap(([, examples]) => examples)
  .join(' ').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  .split(/\s+/).filter(word => /^[a-z]{2,20}$/.test(word));
const playerVocabulary = [...new Set(playerWords)].slice(0, 20).join(',');

// `interceptTranscript(req, result)` may replace a recognized transcript before
// it reaches the page (Household's owner unlock); null keeps the answer as is.
async function interceptedAnswer(interceptTranscript, req, response, buffer) {
  if (!interceptTranscript || !response.ok || !/json/i.test(response.headers.get('content-type') || '')) return null;
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch { return null; }
  const result = body?.data && typeof body.data === 'object' ? body.data : body;
  if (typeof result?.text !== 'string') return null;
  return interceptTranscript(req, result);
}

function registerTranscriptionProxy(router, { express, normalizeMultipart, upstream, fetchWithTimeout, timeoutMs, fail, interceptTranscript = null, observeUpload }) {
  router.post('/transcribe', express.raw({ type: () => true, limit: '32mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return fail(res, 400, 'audio payload is required', 'VOIX_INVALID_REQUEST');
    }
    try { observeUpload?.(req); } catch { /* Diagnostics cannot block recognition. */ }
    const abort = new AbortController();
    const close = () => { if (!res.writableFinished) abort.abort(); };
    res.once?.('close', close);
    try {
      const contentType = req.get('content-type') || 'application/octet-stream';
      const body = normalizeMultipart(req.body, contentType);
      const headers = { 'Content-Type': contentType };
      // The browser selects only a capability. Core supplies the tool actions
      // and guide vocabulary, never client-provided text.
      if (!req.familyDevice && req.get('X-AgentX-Recognition-Context') === 'video_player'
          && ['personal-preview', 'personal-final'].includes(req.get('X-AgentX-Recognition'))) {
        headers['X-AgentX-Video-Actions'] = require('../presentationControl').playerActions.join(',');
        headers['X-AgentX-Video-Vocabulary'] = playerVocabulary;
      }
      const endpoint = process.env.VOIX_SPOKEN_CONTROLS_ENABLED === 'true'
        ? '/v1/audio/transcriptions/controls' : '/v1/audio/transcriptions';
      // Transcription is stateless: the backup may answer while the primary is down.
      const { response, upstream: used } = await upstream.send(endpoint, (url, limitMs = Infinity) => fetchWithTimeout(url, {
        method: 'POST', signal: abort.signal, headers, body
      }, Math.min(timeoutMs(), limitMs)), { method: 'POST', canRetry: () => !abort.signal.aborted });
      const buffer = Buffer.from(await response.arrayBuffer());
      if (abort.signal.aborted) return;
      const replaced = await interceptedAnswer(interceptTranscript, req, response, buffer);
      if (abort.signal.aborted) return;
      if (replaced) return res.status(200).set('X-Voix-Upstream', used).json(replaced);
      const retryAfter = response.headers.get('Retry-After');
      res.status(response.status).set({
        ...(!response.ok && retryAfter && { 'Retry-After': retryAfter }),
        'Content-Type': response.headers.get('content-type') || 'application/json',
        'X-Voix-Upstream': used
      });
      return res.send(buffer);
    } catch (error) {
      if (abort.signal.aborted) return;
      return fail(res, 503, error.message, 'VOIX_UNAVAILABLE');
    } finally {
      res.off?.('close', close);
    }
  });
}

// Someone starts speaking: ask the speech service to run its recognition model
// once now, so the utterance that follows is not its first inference after a
// pause. Best effort on the primary only: a speech service that is unreachable,
// or older than this request, is never an error for the conversation.
const WARM_TIMEOUT_MS = 4000;
async function warmRecognition({ upstream, fetchWithTimeout }, signal) {
  try {
    const { response } = await upstream.send('/api/stt/warm', (url) => fetchWithTimeout(url, { method: 'POST', signal }, WARM_TIMEOUT_MS),
      { canRetry: () => false });
    const body = response.ok ? await response.json().catch(() => null) : null;
    const warmMs = Number(body?.warmMs);
    return { warmed: body?.warmed === true, ...(body?.warmed === true && Number.isFinite(warmMs) && warmMs >= 0 ? { warmMs: Math.round(warmMs) } : {}) };
  } catch {
    return { warmed: false };
  }
}

function registerRecognitionWarmProxy(router, dependencies) {
  router.post('/warm', async (_req, res) => {
    const abort = new AbortController();
    const close = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', close);
    try {
      const result = await warmRecognition(dependencies, abort.signal);
      if (!abort.signal.aborted) res.json(result);
    } finally { res.off('close', close); }
  });
}

module.exports = { registerTranscriptionProxy, registerRecognitionWarmProxy, warmRecognition };
