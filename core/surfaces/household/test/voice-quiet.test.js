'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createVoiceQuiet } = require('../voice-quiet');

test('quiet starts closed, covers concurrent turns and restarts its delay after the last close', () => {
  let time = 1;
  const quiet = createVoiceQuiet({ now: () => time });
  const check = expected => quiet.status({}, {
    set(k, v) { assert.equal(k, 'Cache-Control'); assert.match(v, /no-store/); },
    json(body) { assert.deepEqual(body, { contract: 'agentx.voice-quiet/v1', quiet: expected }); }
  });
  check(false);
  time += 60000;
  check(true);
  let calls = 0;
  const a = new EventEmitter(), b = new EventEmitter();
  quiet.observe({ method: 'GET' }, a, () => calls++);
  check(true);
  quiet.observe({ method: 'POST' }, a, () => calls++);
  quiet.observe({ method: 'POST' }, b, () => calls++);
  check(false);
  a.emit('finish');
  a.emit('close');
  time += 61000;
  check(false);
  b.emit('close');
  time += 59999;
  check(false);
  time++;
  check(true);
  assert.equal(calls, 3);
});

test('routes observe the speech payload before reading it, excluding warmup and status', async t => {
  const express = require('express');
  const app = express();
  const original = require('../voice-quiet').createVoiceQuiet;
  const seen = [];
  t.mock.method(require('../voice-quiet'), 'createVoiceQuiet', () => ({
    ...original(), observe(req, res) { seen.push(req.originalUrl); res.sendStatus(204); }
  }));
  require('../voix-routes').registerVoixRoutes(app, {
    express, standardJsonParser: express.json(), voixUpstream: {}
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await require('node:events').once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port;
  const paths = ['/api/voix/transcribe', '/api/voix/synthesize', '/api/voix/synthesize/stream',
    '/api/voice-personas/family/sessions/a/turns/text'];
  for (const path of paths) assert.equal((await fetch(root + path, { method: 'POST' })).status, 204);
  assert.equal((await fetch(root + '/api/voice-personas/family/sessions/a/warm', { method: 'POST' })).status, 404);
  assert.equal(app.locals.isVoiceQuiet(), false);
  const result = await fetch(root + '/api/voix/quiet');
  assert.deepEqual(await result.json(), { contract: 'agentx.voice-quiet/v1', quiet: false });
  assert.deepEqual(seen, paths);
});
