'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { createAgentXProfileGuard } = require('../../../../shared/agentxRuntimeProfile');
const { register, ASSET_LIMIT, PAGE_LIMIT, SCRIPT_LIMIT } = require('../station');

const source = 'https://graphics.example';
const env = { STATION_MODULE_URL: source + '/station.html' };
const page = '/station?live=core';
const script = '/api/station/assets/station-abc.js';
const texture = '/assets/sbqc/orbital/earth-day.jpg';
const textures = [
  texture, '/assets/sbqc/orbital/earth-night.jpg', '/assets/sbqc/orbital/earth-mask.jpg',
  '/assets/sbqc/orbital/earth-clouds.png', '/assets/station/earth-clouds-4k.jpg',
  '/assets/station/moon-4k.jpg', '/assets/archives/milky-way/moon.jpg', '/assets/sbqc/orbital/iss.png',
  '/assets/station/milky-way-4k.jpg', '/assets/station/earth-day-8k.jpg', '/assets/station/earth-night-4k.jpg'
];
const hand = '/assets/xr/profiles/generic-hand/left.glb';
const html = `<!doctype html>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>">
<script type="module" crossorigin src="/assets/station-abc.js"></script>
<link rel="modulepreload" crossorigin href="/assets/three.module-test.js">
<canvas id="station-canvas"></canvas>
<a data-param="demo" href="?demo=1">Démo</a><a data-param="intro" href="?intro=0">Sans intro</a>`;
const privateCache = 'private, no-store';
const response = (type, body, extra) => new Response(body, { headers: { 'content-type': type, ...extra } });

function server(fetchWithTimeout, overrides = {}) {
  const app = express();
  app.use(createAgentXProfileGuard(overrides.profile || 'full'));
  app.use((req, res, next) => {
    req.familyDevice = overrides.device;
    res.set('Content-Security-Policy', "img-src https:; script-src 'self' 'unsafe-inline'");
    next();
  });
  register({ app, env: overrides.env || env, fetchWithTimeout });
  return request(app);
}

test('the browser and upstream both get live=core, with only build-declared sibling modules', async () => {
  const calls = [];
  const owner = server(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('station.html')) return response('text/html; charset=UTF-8', html);
    return response('text/javascript', 'export {};');
  });
  await owner.get('/station').expect(302).expect('Location', page);
  await owner.get('/station?intro=0&view=station').expect(302).expect('Location', page + '&intro=0&view=station');
  const result = await owner.get(page + '&intro=0&view=station').set('Cookie', 'private=yes').expect(200);
  assert.ok(result.text.includes('src="' + script + '"'));
  assert.ok(result.text.includes('href="/api/station/assets/three.module-test.js"'));
  assert.match(result.text, /Sans intro/);
  assert.doesNotMatch(result.text, /demo|graphics\.example/i);
  assert.equal(result.headers['permissions-policy'], 'xr-spatial-tracking=(self)');
  const policy = result.headers['content-security-policy'];
  assert.match(policy, /script-src 'self';/);
  assert.match(policy, /img-src 'self' data: blob:;/);
  assert.match(policy, /connect-src 'self' data: blob:;/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /frame-src 'self';/);
  assert.doesNotMatch(policy, /https:|unsafe-eval/);
  for (const path of [script, '/api/station/assets/three.module-test.js', script]) {
    const js = await owner.get(path).set('Authorization', 'Bearer private').expect(200, 'export {};');
    assert.match(js.headers['content-type'], /javascript/);
    assert.equal(js.headers['cache-control'], privateCache);
  }
  assert.equal(result.headers['cache-control'], privateCache);
  assert.deepEqual(calls, ['/station.html?live=core', '/assets/station-abc.js', '/assets/three.module-test.js', '/assets/station-abc.js']
    .map(path => ({ url: source + path, options: { redirect: 'error', cache: 'no-store' } })));
});

test('the station follows a new build immediately and never serves a stale script on failure', async () => {
  let entry = 'station-abc.js';
  let body = 'export const version = 1;';
  const owner = server(async url => {
    if (url.includes('station.html')) return response('text/html', html.replace('station-abc.js', entry));
    if (!body) throw new Error('Upstream unavailable');
    return response('text/javascript', body);
  });
  await owner.get(page).expect(200);
  await owner.get(script).expect(200, body);
  body = 'export const version = 2;';
  await owner.get(script).expect(200, body);
  body = null;
  await owner.get(script).expect(502);
  entry = 'station-new.js';
  body = 'export const host = row => row.hostname;';
  const next = await owner.get(page).expect(200);
  assert.ok(next.text.includes('/api/station/assets/' + entry));
  await owner.get(script).expect(404);
  await owner.get('/api/station/assets/' + entry).expect(200, body);
});

test('all station textures, XR models and profiles retain their bytes and types', async () => {
  const bytes = Buffer.from([0, 255, 42, 10]);
  const images = textures.map(path => [path, path.endsWith('.png') ? 'image/png' : 'image/jpeg']);
  for (const [path, mime] of [...images,
    [hand, 'model/gltf-binary'], ['/assets/xr/profiles/generic-trigger/controller.gltf', 'model/gltf+json'],
    ['/assets/xr/profiles/profilesList.json', 'application/json']]) {
    const owner = server(async (url, options) => {
      assert.equal(url, source + path);
      assert.deepEqual(options, { redirect: 'error', cache: 'no-store' });
      return response(mime.startsWith('model/') ? 'application/octet-stream' : mime, mime.endsWith('json') ? '{}' : bytes);
    });
    const result = await owner.get(path).expect(200);
    assert.equal(result.headers['content-type'].split(';')[0], mime);
    assert.equal(result.headers['x-content-type-options'], 'nosniff');
    assert.equal(result.headers['cache-control'], privateCache);
    if (mime.startsWith('image/')) assert.deepEqual(result.body, bytes);
  }
});

test('no arbitrary proxy, test data, writes, demo profile or locked device', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return response('text/html', html); };
  const owner = server(fetcher);
  await owner.get(page).expect(200);
  for (const query of ['live=demo', 'live=core&live=demo', 'demo=1', 'url=https://other.example', 'at=2030', 'view=screen']) {
    await owner.get('/station?' + query).expect(400);
  }
  for (const path of ['/api/station/assets/other.js', '/api/station/assets/a%2Fb.js', '/assets/xr/profiles/other.json',
    '/assets/sbqc/orbital/private.jpg', '/assets/station/other.jpg', '/assets/archives/milky-way/other.jpg']) await owner.get(path).expect(404);
  for (const path of [script, ...textures, hand]) await owner.get(path + '?url=other').expect(400);
  for (const path of ['/station', page, script, ...textures, hand]) {
    await owner.post(path).expect(404);
    await server(fetcher, { device: {} }).get(path).expect(403);
    await server(fetcher, { env: {} }).get(path).expect(404);
  }
  for (const path of [page, script]) await server(fetcher, { profile: 'demo' }).get(path.toUpperCase()).expect(404);
  for (const url of ['file:///station.html', 'https://user:pass@graphics.example/station.html', source + '/index.html']) {
    const failure = await server(fetcher, { env: { STATION_MODULE_URL: url } }).get(page).expect(502);
    assert.doesNotMatch(failure.text, /graphics|pass|file:/);
  }
  assert.equal(calls, 1);
});

test('rejects static-host fallbacks, external resources, mismatched MIME types and oversized streams', async () => {
  for (const content of ['<title>Other app</title>', html + '<script src="https://other.example/a.js"></script>',
    html + '<link rel="modulepreload" href="//other.example/b.js">', html + ' '.repeat(PAGE_LIMIT)]) {
    await server(async () => response('text/html', content)).get(page).expect(502);
  }
  const fallback = server(async () => response('text/html', html));
  await fallback.get(page).expect(200);
  for (const path of [script, ...textures, hand]) await fallback.get(path).expect(502);
  await server(async () => response('image/png', 'test')).get(texture).expect(502);
  await server(async () => response('image/jpeg', 'a', { 'content-length': String(ASSET_LIMIT + 1) })).get(texture).expect(502);
  const large = server(async url => url.includes('station.html') ? response('text/html', html)
    : response('application/javascript', Buffer.alloc(SCRIPT_LIMIT + 1)));
  await large.get(page).expect(200);
  await large.get(script).expect(502);
  const chunk = Buffer.alloc(1024 * 1024);
  let count = 0, cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { count++; controller.enqueue(chunk); },
    cancel() { cancelled = true; }
  });
  await server(async () => response('image/jpeg', stream)).get(texture).expect(502);
  assert.ok(cancelled && count <= ASSET_LIMIT / chunk.length + 2);
});
