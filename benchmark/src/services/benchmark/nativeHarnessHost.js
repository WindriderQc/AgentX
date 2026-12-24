'use strict';

// The network allowlist is part of the immutable target and WorkerEnvelope.
// Keep the harness pseudo-host for result grouping, and reserve the actual
// Ollama host selected by Core for this native profile.
function nativeHarnessHost(target) {
  if (target?.adapter?.name !== 'hermes-native') return null;
  const destinations = (target.nativePolicy?.networkDestinations || []).filter(d => d !== 'ollama');
  const match = destinations[0]?.match(/^(https?):([a-z0-9.-]+(?::\d+)?)$/i);
  if (target.tier !== 'local' || target.mode !== 'native_agent' || destinations.length !== 1 || !match) {
    throw new Error('Hermes native requires exactly one local execution host');
  }
  return new URL(match[1] + '://' + match[2]).origin;
}

module.exports = { nativeHarnessHost };
