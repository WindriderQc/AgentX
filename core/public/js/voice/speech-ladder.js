/* Voice fallback ladder for browser speech. A surface lists its voices in order;
   the first one whose stream is accepted speaks, and the device's own voice is
   the last rung when the surface allows it. */
(function (root) {
  'use strict';

  // Load only the two optional public status sounds, never user speech. An
  // unavailable file must not delay playback while the service is offline.
  async function preload(clips, language, { file, text }, fetchAudio) {
    const match = /^maintenance-(fr|en)-[a-f0-9]{16}\.wav$/.exec(file);
    if (!match || match[1] !== language || !text) return;
    const response = await fetchAudio('/assets/household/sounds/' + file, { mode: 'same-origin', redirect: 'error' });
    const size = Number(response.headers.get('content-length'));
    if (!response.ok || !(size > 44 && size <= 512 * 1024)) {
      await response.body?.cancel?.();
      return;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const header = String.fromCharCode(...bytes.subarray(0, 12));
    if (bytes.length === size && header.startsWith('RIFF') && header.endsWith('WAVE')) {
      clips.set(language, { text, bytes });
    }
  }

  function createSpeechLadder({ request, maintenance, fetchAudio = root.fetch, deviceVoice = () => false, unavailable = 'Speech is unavailable.' }) {
    const clips = new Map();
    for (const language of ['fr', 'en']) {
      if (maintenance?.[language]) preload(clips, language, maintenance[language], fetchAudio).catch(() => {});
    }
    // Speech this ladder returned -> the rung that produced it.
    const rungs = new WeakMap();
    const issued = (speech, rung) => { rungs.set(speech, rung); return speech; };
    const rungOf = speech => (speech && typeof speech === 'object' ? rungs.get(speech) : undefined);
    // `after` is speech from this ladder whose accepted stream failed while it
    // played: the same text starts on the rung below it, never on that voice again.
    async function speak({ text, language, choices = [], after = null }, signal) {
      const first = after ? (rungOf(after) ?? choices.length - 1) + 1 : 0;
      for (let rung = first; rung < choices.length; rung++) {
        let response;
        try { response = await request({ text, language, choice: choices[rung] }, signal); }
        catch (error) { if (signal.aborted) throw error; break; }
        if (response.ok) return issued(response, rung);
        await response.body?.cancel?.().catch(() => {});
        // Invalid requests and access refusals are terminal, not voice outages.
        if ([400, 401, 403, 413].includes(response.status)) {
          throw Object.assign(new Error(`Speech request was refused (${response.status}). The complete answer remains on screen.`), { status: response.status });
        }
      }
      const notice = clips.get(language);
      const recorded = notice && notice.text === text.trim();
      if (!signal.aborted && recorded && !after?.browserSpeech && first <= choices.length) {
        return issued(new Response(notice.bytes, { headers: { 'Content-Type': 'audio/wav' } }), choices.length);
      }
      const last = choices.length + (recorded ? 1 : 0);
      const device = !signal.aborted && !after?.browserSpeech && first <= last && deviceVoice({ text, language });
      if (device) {
        return issued({ browserSpeech: { text, language, ...(device.localOnly === true && { localOnly: true }) } }, last);
      }
      throw new Error(unavailable);
    }
    return { speak, rungOf };
  }

  const api = { createSpeechLadder };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AgentXSpeechLadder = api;
})(typeof window === 'undefined' ? globalThis : window);
