'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const tests = [
  ...(process.platform === 'win32' ? [] : [[process.execPath, ['--test', ...['run', 'triage', 'hermes'].map(name => `integrations/secretary-triage/${name}.test.mjs`)]]]),
  [process.execPath, ['--test', 'integrations/photo-import/test/import.test.cjs', 'integrations/photo-import/test/phone-workbench.test.cjs']],
  ...(process.platform === 'win32' ? [] : [[process.env.AGENTX_PYTHON_BIN || 'python3', ['-m', 'unittest', 'discover', '-s', 'integrations/codex', '-p', 'test_*.py']]]),
  [process.execPath, ['--test', 'integrations/hermes/dashboard-voice/test/bridge.test.cjs', 'integrations/hermes/dashboard-voice/test/context.test.cjs', 'integrations/hermes/dashboard-voice/test/adapter.test.cjs']],
  [process.env.AGENTX_PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'), ['-m', 'unittest', 'discover', '-s', 'integrations/hermes/dashboard-voice/test', '-p', 'test_*.py']],
  [process.execPath, ['--test', 'integrations/dsh/coding-team/test/client.test.mjs', 'integrations/dsh/coding-team/test/workspaces.test.mjs', 'integrations/coding/tests/dsh_archive_attachments.test.mjs']],
  [process.execPath, ['--test', 'integrations/operations/tests/heavy-work-queue.test.cjs', 'integrations/operations/tests/island-executor.test.cjs', 'scripts/maintenance-benchmark.test.cjs']],
  [process.execPath, ['--test', ...['codex-usage-sync', 'runtime-usage-sync', 'alert-governance-sweep', 'core-read-refusal', 'sync-openclaw-schedule', 'native-data-collectors-verifier', 'alert-telegram-relay', 'telegram-quarantine', 'telegram-quarantine-cli', 'secretary-alert', 'report-telegram', 'council-telegram-relay'].map(name => `integrations/operations/tests/${name}.test.js`)]],
  [process.execPath, ['--test', 'integrations/openclaw/gmail-secretary/test/index.test.js', 'integrations/openclaw/gmail-secretary/test/triage-rules.test.js', 'integrations/openclaw/gmail-secretary/test/provenance.test.js', 'integrations/openclaw/gmail-secretary/test/agent-scope.test.js', 'integrations/openclaw/gmail-secretary/test/label-approval.test.js', 'integrations/openclaw/gmail-secretary/test/send-approval.test.js', 'integrations/openclaw/gmail-secretary/test/send-receipts.test.js', 'integrations/openclaw/gmail-secretary/test/journal-outbox.test.js', 'integrations/openclaw/gmail-secretary/test/triage-journal.test.js', 'integrations/openclaw/dsh-coding-agent/test/index.test.js', 'integrations/openclaw/jobs/subscriptions/test/subscription-audit.test.js']],
  ...['secretary', 'memory-review', 'coding', 'openclaw/jobs', 'operations', 'island'].map(name => [process.env.AGENTX_PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'), ['-m', 'unittest', 'discover', '-s', `integrations/${name}/tests`, '-v']])
];
for (const [command, args] of tests) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) { process.exitCode = result.status ?? 1; break; }
}
