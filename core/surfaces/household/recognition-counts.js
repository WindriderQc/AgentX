'use strict';

// One bounded summary across all clients. Declared sources are not identities
// and must never decide priority, authentication, dispatch or the quiet signal.
const SOURCES = new Set(['family-standby-preview', 'family-preview', 'family-final', 'personal-preview', 'personal-final']);
const MIB = 1024 * 1024;

function createRecognitionCounts({ logger, schedule = setTimeout }) {
  let current;
  function flush() {
    const { uploads, bytes, familyDevice, sources } = current;
    current = null;
    if (uploads < 12 && bytes < 16 * MIB) return;
    try {
      logger.info('VoiX transcription burst', {
        windowSeconds: 60, uploads, uploadMiB: Math.round(bytes / MIB), familyDevice, sources
      });
    } catch { /* Observation is best effort. */ }
  }
  return req => {
    if (!logger?.info) return;
    if (!current) {
      schedule(flush, 60000).unref?.();
      current = { uploads: 0, bytes: 0, familyDevice: 0, sources: {} };
    }
    const label = req.get('X-AgentX-Recognition');
    const source = SOURCES.has(label) ? label : 'other';
    current.uploads++;
    current.bytes += req.body.length;
    if (req.familyDevice) current.familyDevice++;
    current.sources[source] = (current.sources[source] || 0) + 1;
  };
}

module.exports = { createRecognitionCounts };
