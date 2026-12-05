'use strict';

const http = require('node:http');
const Conversation = require('../../models/Conversation');
const { createHermesProfileSource } = require('../../src/services/conversations/hermesProfileSource');
const { forSurface } = require('../../src/services/surfaceConversationService');

test('two native profiles share the Runs protocol and keep scoped durable conversations', async () => {
  const submissions = [], history = new Map(), runs = new Map();
  const server = http.createServer(async (req, res) => {
    const [, profile, , , run, action] = req.url.split('/');
    const key = req.headers['x-hermes-session-key'];
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && !run) {
      let bytes = ''; for await (const data of req) bytes += data;
      const body = JSON.parse(bytes);
      submissions.push({ key, profile, body });
      const turns = [...(history.get(key) || []), body.input[0].content];
      history.set(key, turns);
      const runId = 'run_fixture_' + submissions.length;
      runs.set(runId, { run_id: runId, status: 'completed', output: turns.join(' / '),
        runtime: profile === 'beta' ? { model: 'observed-fixture-model', provider: 'fixture' } : {} });
      return res.end(JSON.stringify({ run_id: runId }));
    }
    if (action === 'events') {
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end('data: ' + JSON.stringify({ event: 'run.completed', run_id: run }) + '\n\n');
    }
    res.end(JSON.stringify(runs.get(run)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const surface = 'playground-lab';
  const profiles = ['alpha', 'beta'].map(profileId => ({ profileId, label: 'Lab ' + profileId,
    url: 'http://127.0.0.1:' + server.address().port + '/' + profileId, token: 'synthetic' }));
  const actor = { ownerId: 'fixture-owner' }, authorize = async (caller, selection) =>
    caller.ownerId === actor.ownerId || (caller.ownerId === 'other' && selection.agentId === 'beta');
  const source = () => createHermesProfileSource({ surface, profiles, authorize });
  try {
    const first = source();
    const empty = createHermesProfileSource({ surface, authorize: () => true });
    expect(await empty.list(actor)).toEqual([]);
    await expect(empty.start(actor, 'alpha')).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    const permissive = createHermesProfileSource({ surface, profiles, authorize: () => true });
    expect(await permissive.list({ ownerId: 'default' })).toEqual([]);
    expect(await first.list({})).toEqual([]);
    expect(await first.list({ ownerId: 'other' })).toEqual([{ name: 'Lab beta', execution: { source: 'hermes', mode: 'agent', agentId: 'beta' } }]);
    const alpha = (await first.start(actor, 'alpha')).conversationId;
    const input = { conversationId: alpha, profileId: 'alpha', turnId: 'turn:one', text: 'violet',
      history: [{ role: 'system', content: 'excluded' }], turnContext: 'excluded', persona: 'excluded' };
    const moved = createHermesProfileSource({ surface, profiles: [{ ...profiles[0], url: profiles[0].url + '/moved' }], authorize });
    await expect(moved.turn(actor, input)).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    expect(await first.turn(actor, input)).toMatchObject({ text: 'violet', metadata: { model: '', provider: '' } });
    await expect(first.turn(actor, { ...input, text: 'different' })).rejects.toMatchObject({ code: 'HERMES_TURN_CONFLICT' });
    const revoked = createHermesProfileSource({ surface, profiles, authorize: () => false });
    await expect(revoked.reconcile(actor, input)).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    const restored = source();
    expect((await restored.turn(actor, { ...input, turnId: 'turn:two', text: 'green', channel: 'voice' })).text).toBe('violet / green');
    await expect(restored.turn(actor, input)).rejects.toMatchObject({ code: 'HERMES_TURN_ARCHIVED' });
    await expect(restored.turn(actor, { ...input, profileId: 'beta' })).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    await expect(restored.turn({ ownerId: 'other' }, input)).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    const beta = (await restored.start(actor, 'beta')).conversationId;
    const next = { ...input, conversationId: beta, profileId: 'beta', text: 'orange' };
    await expect(restored.turn({ ownerId: 'other' }, next)).rejects.toMatchObject({ code: 'HERMES_BINDING_UNAVAILABLE' });
    const result = await restored.turn(actor, next);
    expect(result).toMatchObject({ text: 'orange', execution: { source: 'hermes', mode: 'agent', agentId: 'beta' },
      metadata: { model: 'observed-fixture-model', provider: 'fixture', runId: 'run_fixture_3' } });
    expect((await restored.turn(actor, next)).text).toBe('orange');
    expect(submissions.map(call => call.body)).toEqual(['violet', 'green', 'orange'].map(text => ({ input: [{ role: 'user', content: text }], instructions: '' })));
    expect(submissions[0].key).toBe(submissions[1].key);
    expect(submissions[2].key).not.toBe(submissions[0].key);
    expect(submissions.map(call => call.profile)).toEqual(['alpha', 'alpha', 'beta']);
    expect(await forSurface(surface).countTurns({ sessionId: alpha })).toBe(2);
    expect(await forSurface(surface).countTurns({ sessionId: beta })).toBe(1);
    expect(await restored.reconcile(actor, { conversationId: beta, profileId: 'beta' })).toEqual({ state: 'completed' });
    expect(await forSurface(surface).countTurns({ sessionId: beta })).toBe(1);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await Conversation.deleteMany({ surface });
  }
});
