'use strict';

// Explicit operator decision. Missing configuration or an unreachable gateway
// must still show up as a failed observation on installations using OpenClaw.
function openClawRetired(env = process.env) {
  const raw = String(env.AGENTX_OPENCLAW_RETIRED ?? '').trim().toLowerCase();
  if (['true', '1'].includes(raw)) return true;
  if (['false', '0', ''].includes(raw)) return false;
  throw new Error('AGENTX_OPENCLAW_RETIRED must be true or false');
}

module.exports = { openClawRetired };
