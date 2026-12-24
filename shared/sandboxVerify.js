'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

// Verification code sees a read-only checkout, fresh /tmp, no home or network.
// This capability never falls back to running worker-controlled code on the host.
function sandboxVerify(directory, verification) {
  const started = Date.now();
  const args = ['--die-with-parent', '--unshare-net', '--unshare-pid', '--ro-bind', '/usr', '/usr',
    '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/workspace', '--ro-bind', directory, '/workspace',
    '--chdir', '/workspace', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'HOME', '/tmp', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1'];
  const argv = [...verification.argv];
  if (argv[0] === '/node/node') args.push('--dir', '/node', '--ro-bind', fs.realpathSync(process.execPath), '/node/node');
  const result = spawnSync('/usr/bin/bwrap', [...args, ...argv], {
    encoding: 'utf8', timeout: verification.timeoutMs, maxBuffer: 1024 * 1024
  });
  return { pass: !result.error && result.status === 0, code: result.error?.code || (result.status === 0 ? 'PASSED' : 'VERIFICATION_FAILED'),
    exitCode: result.status, durationMs: Date.now() - started,
    output: `${result.stdout || ''}${result.stderr || ''}` };
}

module.exports = { sandboxVerify };
