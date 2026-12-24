'use strict';

const { openClawRetired } = require('../../src/services/openClawRetirement');
const path = require('path');

const inventory = value => openClawRetired() ? undefined : value;
const firstNonEmpty = (...values) => values.find(value => String(value || '').trim());

function normalizeStrictHostKey(value) {
  const raw = String(value ?? 'no').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(raw)) return 'yes';
  if (['0', 'false', 'no', 'off', ''].includes(raw)) return 'no';
  return raw;
}

// Keep the original bridge defaults for callers using the inventory export.
function buildSshArgs(target, command, options = {}) {
  const strict = normalizeStrictHostKey(
    options.sshStrictHostKeyChecking
      ?? inventory(process.env.OPENCLAW_INVENTORY_SSH_STRICT_HOST_KEY_CHECKING)
      ?? process.env.OLLAMA_SSH_STRICT_HOST_KEY_CHECKING
      ?? 'no'
  );
  const keyPath = firstNonEmpty(
    options.sshKeyPath,
    inventory(process.env.OPENCLAW_INVENTORY_SSH_KEY_PATH),
    process.env.OLLAMA_SSH_KEY_PATH
  );
  const knownHostsPath = firstNonEmpty(
    options.sshKnownHostsPath,
    inventory(process.env.OPENCLAW_INVENTORY_SSH_KNOWN_HOSTS_PATH),
    keyPath
      ? (String(keyPath).startsWith('/')
        ? path.posix.join(path.posix.dirname(String(keyPath)), 'known_hosts')
        : path.join(path.dirname(String(keyPath)), 'known_hosts'))
      : ''
  );
  const args = [
    '-o', 'BatchMode=yes',
    '-o', `StrictHostKeyChecking=${strict}`,
  ];
  if (strict === 'no') {
    args.push('-o', 'UserKnownHostsFile=/dev/null');
  } else if (knownHostsPath) {
    args.push('-o', `UserKnownHostsFile=${knownHostsPath}`);
  }

  const port = firstNonEmpty(options.sshPort, inventory(process.env.OPENCLAW_INVENTORY_SSH_PORT));
  if (port) args.push('-p', String(port));

  if (keyPath) args.push('-i', String(keyPath));

  args.push(target, command);
  return args;
}

// Mail and Calendar select separate credential hosts. A missing service
// setting preserves the old inventory target, never the supervisor's target.
function credentialHostTarget(configured, override) {
  const target = String(override ?? (configured || inventory(process.env.OPENCLAW_INVENTORY_SSH_TARGET) || '')).trim();
  return /^[a-z0-9_.@:-]+$/i.test(target) && !target.startsWith('-') ? target : '';
}

// Explicit runner options win. During migration, unset settings still use
// the corresponding bridge defaults without changing inventory credentials.
function operationsSshCommand(target, command, options = {}) {
  const bin = firstNonEmpty(options.sshBin, process.env.AGENTX_OPERATIONS_SSH_BIN,
    inventory(process.env.OPENCLAW_INVENTORY_SSH_BIN), 'ssh');
  const args = buildSshArgs(target, command, {
    sshKeyPath: firstNonEmpty(options.sshKeyPath, process.env.AGENTX_OPERATIONS_SSH_KEY_PATH),
    sshKnownHostsPath: firstNonEmpty(options.sshKnownHostsPath, process.env.AGENTX_OPERATIONS_SSH_KNOWN_HOSTS_PATH),
    sshPort: firstNonEmpty(options.sshPort, process.env.AGENTX_OPERATIONS_SSH_PORT),
    sshStrictHostKeyChecking: options.sshStrictHostKeyChecking
      ?? firstNonEmpty(process.env.AGENTX_OPERATIONS_SSH_STRICT_HOST_KEY_CHECKING)
  });
  return { bin, args };
}

function codingSshCommand(target, command, options = {}) {
  if (openClawRetired()) return operationsSshCommand(target, command, options);
  return { bin: firstNonEmpty(options.sshBin, inventory(process.env.OPENCLAW_INVENTORY_SSH_BIN), 'ssh'), args: buildSshArgs(target, command, options) };
}

module.exports = { buildSshArgs, codingSshCommand, credentialHostTarget, operationsSshCommand };
