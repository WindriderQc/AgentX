'use strict';
// STATION_TEST_DIST=/path/to/GraphysX-Web/dist node core/tests/browser/stationJourney.cjs
// Two loopback origins, the real Core relay and a built GraphysX station. The
// telemetry is synthetic except for a fixed historical ISS element set. The
// XR stub stops at requestSession, before headset use.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const diskx = require('../../surfaces/diskx');

if (!process.env.STATION_TEST_DIST) throw new Error('STATION_TEST_DIST must point to a GraphysX-Web release');
const dist = path.resolve(process.env.STATION_TEST_DIST);
fs.accessSync(path.join(dist, 'station.html'));

const textures = [
  ...['day.jpg', 'night.jpg', 'mask.jpg'].map(name => '/assets/sbqc/orbital/earth-' + name),
  '/assets/station/earth-clouds-4k.jpg', '/assets/station/moon-4k.jpg', '/assets/sbqc/orbital/iss.png'
];
const moonFallback = '/assets/archives/milky-way/moon.jpg';
const cloudFallback = '/assets/sbqc/orbital/earth-clouds.png';
const profiles = [
  'profilesList.json', 'generic-hand/left.glb', 'generic-hand/right.glb',
  'generic-trigger/profile.json', 'generic-trigger/controller.gltf',
  ...['oculus-touch-v3', 'meta-quest-touch-plus'].flatMap(id => ['profile.json', 'left.glb', 'right.glb'].map(file => id + '/' + file))
].map(file => '/assets/xr/profiles/' + file);

function mountFixtures(app) {
  const generatedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 60000).toISOString();
  const revision = 'a'.repeat(64);
  const data = {
    // Historical CelesTrak pair used in mcpIssTools.test.js. The feed carries
    // NORAD identifiers as strings, and the orbit epoch comes from the TLE.
    '/api/data-toolbox/live-data/satellites/latest': [{
      ts: '2026-10-24T06:00:00Z',
      payload: {
        noradId: '25544',
        tle1: '1 25544U 98067A   26297.20915682  .00007800  00000+0  14938-3 0  9991',
        tle2: '2 25544  51.6335  21.6229 0006884 302.9098  57.1228 15.49030149591752'
      }
    }],
    '/api/nerve-center/ecosystem/live': {
      contract: 'agentx.ecosystem-live/v2', generatedAt, expiresAt,
      // A Core composition can include nodes outside the station's static catalogue.
      nodes: [{ id: 'fixture-sensor', state: 'online', source: 'host_collector',
        observedAt: generatedAt, expiresAt, freshness: 'current' }],
      read: { contract: 'agentx.presentation-read/v1', id: 'view_' + revision, revision,
        source: 'core.ecosystem.live', observedAt: generatedAt, expiresAt }
    },
    '/api/nerve-center/inference/gpu-status': [],
    '/api/nerve-center/orbits/live': { contract: 'agentx.orbit-live/v1', generatedAt, expiresAt, satellites: [] },
    '/api/station/clouds/meta': { acquiredAt: generatedAt, expiresAt, stale: false, attribution: 'Fixture' }
  };
  for (const [route, payload] of Object.entries(data)) {
    app.get(route, (_req, res) => res.json({ status: 'success', data: payload }));
  }
  app.get('/api/station/clouds', (_req, res) => res.set('X-Clouds-Acquired-At', generatedAt)
    .sendFile(path.join(dist, cloudFallback)));
  return { generatedAt, endpoints: [...Object.keys(data), '/api/station/clouds'] };
}

async function checkStation(page, origin, { generatedAt, endpoints }) {
  const errors = [], loaded = new Set();
  const allowed = request => request.method() === 'GET' && new URL(request.url()).origin === origin;
  // Routing intercepts the first hop. Also observe each redirect destination.
  page.on('request', request => {
    if (!allowed(request)) errors.push(request.method() + ' ' + request.url());
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(request.url()));
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
    if (response.ok()) loaded.add(new URL(response.url()).pathname);
  });
  await page.route('**/*', route => allowed(route.request()) ? route.continue() : route.abort());
  await page.addInitScript(() => {
    window.violations = [];
    document.addEventListener('securitypolicyviolation', event => {
      window.violations.push([event.effectiveDirective, event.blockedURI]);
    });
    window.xrRequests = [];
    Object.defineProperty(navigator, 'xr', { value: {
      isSessionSupported: async mode => mode === 'immersive-vr',
      requestSession: async mode => {
        window.xrRequests.push({ mode, activated: navigator.userActivation.isActive });
        throw new DOMException('No physical headset in this fixture', 'NotAllowedError');
      }
    } });
  });

  const response = await page.goto(origin + '/station');
  assert.equal(response.status(), 200);
  assert.equal(page.url(), origin + '/station?live=core');
  assert.match(response.headers()['content-security-policy'], /script-src 'self'/);
  assert.equal(response.headers()['permissions-policy'], 'xr-spatial-tracking=(self)');
  await page.waitForFunction(() => {
    const state = window.graphysxStation?.state();
    return state?.earth === 'ready' && state.clouds.source === 'core' &&
      state.satellites.status === 'available' && state.iss?.world?.length === 3;
  });
  const state = await page.evaluate(() => window.graphysxStation.state());
  assert.equal(state.station.pollCore, true);
  assert.equal(await page.locator('a[data-param="demo"]').count(), 0);
  assert.equal(state.station.live, 'available');
  assert.equal(state.iss.epoch, '2026-10-24T05:01:11.149Z');
  assert.ok(state.iss.world.every(Number.isFinite), 'The ISS has a computed position');
  assert.equal(state.demo, false);
  assert.equal(state.clouds.acquiredAt, generatedAt);
  for (const url of [...textures, ...endpoints]) assert.ok(loaded.has(url), 'Missing GET ' + url);

  // Use a module from this release without embedding a host inventory here.
  // Core identifies the role in hostId and the machine in hostname.
  const label = await page.evaluate(() => {
    const station = window.graphysxStation;
    const { hostId, index } = station.state().station.reactors[0];
    station.setGpuStatus({ status: 'success', data: [{
      hostId: 'fixture-role', hostname: hostId.toUpperCase(), telemetry: { status: 'fresh' },
      gpus: [{ index, name: 'Fixture GPU', utilization: 42, temperature: 50, vramUsed: 1, vramTotal: 4 }]
    }] });
    return station.state().station.reactors[0].label;
  });
  assert.match(label, /Fixture GPU .*42 % .*50 °C .*VRAM 25 %/);
  await page.waitForFunction(() => document.querySelector('#station-readout')?.textContent.includes('Fixture'));
  assert.match(await page.locator('#station-readout').textContent(), /Nuages .*UTC/);

  // Fetch the fallback textures explicitly. XR devices fetch profiles on connection.
  await page.evaluate(async paths => Promise.all(paths.map(async url => {
    const result = await fetch(url);
    if (!result.ok || !(await result.arrayBuffer()).byteLength) throw new Error('Missing station asset ' + url);
  })), [cloudFallback, moonFallback, ...profiles]);
  assert.deepEqual(await page.evaluate(() => window.xrRequests), []);
  await page.getByRole('button', { name: 'Entrer dans la station' }).click();
  assert.deepEqual(await page.evaluate(() => window.xrRequests), [{ mode: 'immersive-vr', activated: true }]);
  assert.deepEqual(await page.evaluate(() => window.violations), []);
  const scripts = [...loaded].filter(file => file.endsWith('.js'));
  assert.ok(scripts.length > 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, sameOrigin: true, cspViolations: 0, scripts: scripts.length, textures: textures.length + 2,
    apiReads: endpoints.length, xrAssets: profiles.length, xrRequest: 'immersive-vr (simulated)', physicalHeadset: false }));
}

(async () => {
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
  });
  const servers = [];
  const listen = app => new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
    server.once('error', reject);
    servers.push(server);
  });
  try {
    const upstream = await listen(express().use(express.static(dist)));
    const app = express();
    diskx.register({ app, express, env: { STATION_MODULE_URL: upstream + '/station.html' } });
    const fixture = mountFixtures(app);
    const page = await browser.newPage({ viewport: { width: 360, height: 360 }, serviceWorkers: 'block' });
    await checkStation(page, await listen(app), fixture);
  } finally {
    await browser.close();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
