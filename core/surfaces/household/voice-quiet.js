'use strict';

// A conservative, process-local hint for a background worker sharing a voice
// terminal. No transcript, session, audio, caller ID or activity times leave Core.
function createVoiceQuiet({ now = () => performance.now(), quietMs = 60000 } = {}) {
  let active = 0;
  let since = now();
  function observe(req, res, next) {
    if (req.method !== 'POST') return next();
    active++;
    function done() {
      res.off('finish', done);
      res.off('close', done);
      active--;
      since = now();
    }
    res.once('finish', done);
    res.once('close', done);
    next();
  }
  const isQuiet = () => active === 0 && now() - since >= quietMs;
  function status(_req, res) {
    res.set('Cache-Control', 'private, no-store');
    res.json({ contract: 'agentx.voice-quiet/v1', quiet: isQuiet() });
  }
  return { observe, status, isQuiet };
}

module.exports = { createVoiceQuiet };
