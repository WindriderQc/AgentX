'use strict';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execFile: jest.fn() }));
const { execFile } = require('child_process');
const { SecretaryMailControl } = require('../../integrations/runtime-bridges/secretary-mail-control');
const { hostRequest } = require('../../src/services/personalCalendarService');
const { operationsSshCommand } = require('../../integrations/runtime-bridges/host-ssh');
const { buildSshArgs } = require('../../integrations/runtime-bridges/openclaw/agentInventory');

const legacy = {
  OPENCLAW_INVENTORY_SSH_TARGET: 'user@legacy', OPENCLAW_INVENTORY_SSH_BIN: 'legacy-ssh',
  OPENCLAW_INVENTORY_SSH_PORT: '2222', OPENCLAW_INVENTORY_SSH_KEY_PATH: '/old/key',
  OPENCLAW_INVENTORY_SSH_KNOWN_HOSTS_PATH: '/old/trusted', OPENCLAW_INVENTORY_SSH_STRICT_HOST_KEY_CHECKING: 'accept-new'
};
const native = {
  SECRETARY_MAIL_SSH_TARGET: 'user@mail', GOOGLE_CALENDAR_SSH_TARGET: 'user@calendar',
  AGENTX_OPERATIONS_SSH_BIN: 'native-ssh', AGENTX_OPERATIONS_SSH_PORT: '2200',
  AGENTX_OPERATIONS_SSH_KEY_PATH: '/native/key', AGENTX_OPERATIONS_SSH_KNOWN_HOSTS_PATH: '/native/trusted',
  AGENTX_OPERATIONS_SSH_STRICT_HOST_KEY_CHECKING: 'true'
};
const calendar = () => hostRequest({ action: 'calendars' });

beforeEach(() => {
  jest.replaceProperty(process, 'env', { SECRETARY_MAIL_REMOTE_ROOT: '/opt/mail', GOOGLE_CALENDAR_REMOTE_ROOT: '/opt/calendar' });
  execFile.mockReset().mockImplementation((_bin, _args, _options, done) => {
    done(null, { stdout: JSON.stringify({ status: 'success', ok: true, data: {} }) });
  });
});
afterEach(() => jest.restoreAllMocks());

test.each([['absent', {}], ['configured', legacy]])('native hosts and SSH options work with inventory %s', async (_, inventory) => {
  Object.assign(process.env, inventory, native);
  await new SecretaryMailControl().senders();
  await calendar();
  const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/native/trusted',
    '-p', '2200', '-i', '/native/key'];
  expect(execFile.mock.calls[0].slice(0, 2)).toEqual(['native-ssh', [...args, 'user@mail',
    '/usr/bin/python3 /opt/mail/integrations/secretary/secretary_mail_desk.py senders']]);
  expect(execFile.mock.calls[1].slice(0, 2)).toEqual(['native-ssh', [...args, 'user@calendar',
    expect.stringMatching(/^\/usr\/bin\/python3 \/opt\/calendar\/integrations\/google\/calendar_provider\.py /)]]);
});

test('explicit archive destination and SSH options override native settings, including false', async () => {
  Object.assign(process.env, native);
  const mail = new SecretaryMailControl({ sshTarget: 'mirror@host', remoteRoot: '/mirror', sshOptions: {
    sshBin: 'mirror-ssh', sshPort: 2224, sshKeyPath: '/mirror/key', sshStrictHostKeyChecking: false, timeoutMs: 12000
  } });
  await mail.senders();
  expect(execFile.mock.calls[0].slice(0, 3)).toEqual(['mirror-ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
    '-p', '2224', '-i', '/mirror/key', 'mirror@host', '/usr/bin/python3 /mirror/integrations/secretary/secretary_mail_desk.py senders'
  ], expect.objectContaining({ timeout: 12000 })]);
  expect(new SecretaryMailControl({ sshTarget: '' }).available).toBe(false);
});

test('legacy installations still work and the inventory never inherits native service credentials', async () => {
  Object.assign(process.env, legacy);
  await new SecretaryMailControl().senders();
  await calendar();
  const prefix = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=/old/trusted',
    '-p', '2222', '-i', '/old/key', 'user@legacy'];
  for (const [bin, args] of execFile.mock.calls) {
    expect(bin).toBe('legacy-ssh');
    expect(args.slice(0, -1)).toEqual(prefix);
  }
  Object.assign(process.env, native);
  expect(buildSshArgs('user@legacy', 'read')).toEqual([...prefix, 'read']);
});

test('the supervisor keeps strict verification and explicit trusted hosts during a partial migration', () => {
  Object.assign(process.env, legacy, {
    AGENTX_OPERATIONS_SSH_STRICT_HOST_KEY_CHECKING: 'false',
    AGENTX_OPERATIONS_SSH_KEY_PATH: '/new/key', AGENTX_OPERATIONS_SSH_KNOWN_HOSTS_PATH: '/new/trusted'
  });
  const { bin, args } = operationsSshCommand('user@supervisor', 'read', {
    sshStrictHostKeyChecking: 'yes', sshKnownHostsPath: '/explicit/trusted'
  });
  expect(bin).toBe('legacy-ssh');
  expect(args).toEqual(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/explicit/trusted',
    '-p', '2222', '-i', '/new/key', 'user@supervisor', 'read']);
});

test('invalid destinations stop before SSH instead of selecting a different host', async () => {
  Object.assign(process.env, legacy, { SECRETARY_MAIL_SSH_TARGET: '-oInvalid', GOOGLE_CALENDAR_SSH_TARGET: 'user@host extra' });
  await expect(calendar()).rejects.toMatchObject({ code: 'PERSONAL_CALENDAR_UNAVAILABLE' });
  await expect(new SecretaryMailControl().senders()).rejects.toMatchObject({ code: 'SECRETARY_MAIL_UNAVAILABLE' });
  expect(execFile).not.toHaveBeenCalled();
});

test('neither service selects the other credential host or the supervisor by default', async () => {
  Object.assign(process.env, { SECRETARY_MAIL_SSH_TARGET: 'user@mail', AGENTX_OPERATIONS_SSH_TARGET: 'user@supervisor' });
  await expect(calendar()).rejects.toMatchObject({ code: 'PERSONAL_CALENDAR_UNAVAILABLE' });
  delete process.env.SECRETARY_MAIL_SSH_TARGET;
  process.env.GOOGLE_CALENDAR_SSH_TARGET = 'user@calendar';
  await expect(new SecretaryMailControl().senders()).rejects.toMatchObject({ code: 'SECRETARY_MAIL_UNAVAILABLE' });
  expect(execFile).not.toHaveBeenCalled();
});
