import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import gateway from '../../../core/src/services/images/expertGateway.js';
import { studioServer } from '../image-studio-relay.mjs';

test('socket sends the original event stream to Core and never falls back to a network gateway', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-'));
  const socket = join(root, 'studio.sock');
  const env = { AGENTX_IMAGEX_SOCKET: socket, OPENCLAW_GATEWAY_URL: 'not a URL' };
  const server = studioServer('/fixed/worker', { invoke: async (command, input, { emit }) => {
    assert.equal(command, '/fixed/worker');
    assert.deepEqual(input, { action: 'describe' });
    emit({ type: 'started' });
    return { ok: true, expert: 'hermes' };
  } });
  t.after(async () => { if (server.listening) server.close(); await rm(root, { recursive: true }); });
  server.listen(socket);
  await once(server, 'listening');
  const events = [];
  const result = await gateway.invoke({ action: 'describe' }, { env, onEvent: e => events.push(e.type) });
  assert.deepEqual(events, ['started']);
  assert.equal(result.expert, 'hermes');
  server.close();
  await once(server, 'close');
  await assert.rejects(gateway.invoke({ action: 'describe' }, { env }), /ENOENT|ECONNREFUSED/);
  assert.equal(gateway.configured({ ...env, AGENTX_IMAGEX_SOCKET: 'relative' }), false);
});
