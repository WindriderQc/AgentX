'use strict';

const { describe, invoke } = require('./client.cjs');

async function maintain([config, mode = '--refresh-if-needed', ...extra], input = process.stdin) {
  if (extra.length || !['--status', '--check-profile', '--import-profile', '--refresh-if-needed'].includes(mode)) {
    throw new Error('Invalid operation');
  }
  const owner = await describe(config);
  const profile = mode.endsWith('-profile');
  const pipe = profile && require('node:fs').fstatSync(input.fd);
  if (profile && !(pipe.isSocket() || pipe.isFIFO())) throw new Error('Private pipe required');
  const chunks = [];
  if (profile) {
    let bytes = 0;
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > 1048576) throw new Error('Oversize');
      chunks.push(chunk);
    }
  }
  const result = await invoke(owner, profile ? [mode, '-'] : [mode], profile ? Buffer.concat(chunks) : undefined);
  const { expiresAt, ready, refreshDue, refreshed } = result;
  if (!Number.isSafeInteger(expiresAt) || [ready, refreshDue, refreshed].some(v => typeof v !== 'boolean')) {
    throw new Error('Metadata unavailable');
  }
  return { ready, expiresAt, refreshDue, refreshed };
}

if (require.main === module) {
  maintain(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result));
    if (!result.ready) process.exitCode = 1;
  }).catch(error => {
    const known = ['REFRESH_UNCONFIRMED', 'ACCOUNT_MISMATCH', 'RATE_LIMITED', 'ALREADY_PROVISIONED'];
    console.error(known.includes(error.message) ? error.message : 'HERMES_OAUTH_UNAVAILABLE');
    process.exitCode = 1;
  });
}
module.exports = { maintain };
