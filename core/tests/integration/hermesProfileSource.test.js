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
      if (body.input[0].content === 'interrupt') runs.set(runId, { run_id: runId, status: 'interrupted', output: 'private diagnostic' });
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

    // Exercise the installed HTTP boundary with the actual native transport and store.
    const app = require('express')();
    const route = require('supertest')(app);
    const principals = { owner: { ...actor, role: 'owner', verified: true },
      other: { ownerId: 'other', role: 'owner', verified: true },
      fallback: { ownerId: 'default', role: 'owner', verified: true },
      member: { ...actor, role: 'member', verified: true } };
    app.use((req, _res, next) => { req.familyDevice = req.get('x-fixture-family') === 'yes'; next(); });
    require('../../routes/playground-hermes').installPlayground({ app, profiles, authorize,
      resolveOwner: req => principals[req.get('x-fixture-session')] });
    const api = '/api/playground/hermes';
    const owner = { 'x-fixture-session': 'owner' };
    await route.get(api + '/profiles').expect(403);
    await route.get(api + '/profiles').set(owner).set('x-fixture-family', 'yes').expect(403);
    for (const key of ['member', 'fallback']) await route.get(api + '/profiles').set('x-fixture-session', key).expect(403);
    const catalogue = await route.get(api + '/profiles').set(owner).expect(200);
    expect(catalogue.body.profiles).toEqual(await first.list(actor));
    const opened = await route.post(api + '/sessions').set(owner).send({ profileId: 'alpha' }).expect(200);
    const turn = { conversationId: opened.body.conversationId, profileId: 'alpha', turnId: 'http-one', channel: 'text', text: 'one' };
    await route.post(api + '/turns').set(owner).send({ ...turn, persona: 'excluded' }).expect(400);
    await route.post(api + '/turns').set(owner).set('sec-fetch-site', 'cross-site').send(turn).expect(403);
    await route.post(api + '/turns').set(owner).send({ ...turn, conversationId: alpha }).expect(403);
    await route.post(api + '/turns').set(owner).send(turn).expect(200);
    const second = await route.post(api + '/turns').set(owner).send({ ...turn, turnId: 'http-two', text: 'two', channel: 'voice' }).expect(200);
    expect(second.body.text).toBe('one / two');
    const historyPath = api + '/sessions/alpha/' + turn.conversationId;
    const history = await route.get(historyPath).set(owner).expect(200);
    expect(history.body.turns.map(row => row.reply)).toEqual(['one', 'one / two']);
    await route.get(historyPath).set('x-fixture-session', 'other').expect(403);
    await route.get(api + '/sessions/beta/' + turn.conversationId).set(owner).expect(403);
    const inaccessible = await route.get(api + '/sessions').set('x-fixture-session', 'other').expect(200);
    expect(inaccessible.body.sessions).toEqual([]);

    // A terminal failure is archived once and never blocks a subsequent turn.
    const interrupted = { ...turn, turnId: 'http-three', text: 'interrupt' };
    const count = submissions.length;
    for (let i = 0; i < 2; ++i) {
      const refusal = await route.post(api + '/turns').set(owner).send(interrupted).expect(409);
      expect(refusal.body.terminal).toBe(true);
    }
    expect(submissions.length).toBe(count + 1);
    const failed = await route.get(historyPath).set(owner).expect(200);
    expect(failed.body.turns.at(-1)).toMatchObject({ outcome: 'interrupted', reply: '' });
    expect(failed.text).not.toContain('private diagnostic');
    await route.post(api + '/turns').set(owner).send({ ...turn, turnId: 'http-four', text: 'continue' }).expect(200);
    await route.post(api + '/turns').set(owner).send(interrupted).expect(409);
    expect(submissions.length).toBe(count + 2);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await Conversation.deleteMany({ surface: { $in: [surface, 'playground-hermes'] } });
  }
});
