'use strict';

// GraphysX publishes a standalone Vite entry with its own renderer and XR loop.
// The document, its module graph and the absolute texture/model URLs all stay
// on Core. Only a trusted release may run with the owner's browser privileges.
const { configuredModuleUrl, createScriptRelay, readAsset } = require('../household/asset-relay');
const { ownerOnly } = require('../household/family-device');

const PAGE_LIMIT = 64 * 1024;
const SCRIPT_LIMIT = 6 * 1024 * 1024;
const ASSET_LIMIT = 16 * 1024 * 1024;
const PRIVATE = 'private, no-store';
const FETCH_OPTIONS = { redirect: 'error', cache: 'no-store' };
const POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  // The favicon and glTF buffers are embedded. Three loads local blobs for
  // dated clouds and the images embedded in the controller models.
  "img-src 'self' data: blob:", "connect-src 'self' data: blob:",
  // Nestor's own conversation page, so that the station has no second voice loop.
  "frame-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"
].join('; ');

// GraphysX STATION_TEXTURES (including the cloud fallback) and vr-input.
const ASSETS = [
  ...['day.jpg', 'night.jpg', 'mask.jpg', 'clouds.png'].map(name => '/assets/sbqc/orbital/earth-' + name),
  '/assets/station/earth-clouds-4k.jpg',
  '/assets/station/moon-4k.jpg',
  '/assets/station/milky-way-4k.jpg',
  '/assets/station/earth-day-8k.jpg',
  '/assets/station/earth-night-4k.jpg',
  '/assets/archives/milky-way/moon.jpg',
  '/assets/sbqc/orbital/iss.png',
  ...['profilesList.json', 'generic-trigger/profile.json', 'generic-trigger/controller.gltf',
    'generic-hand/left.glb', 'generic-hand/right.glb',
    ...['meta-quest-touch-plus', 'oculus-touch-v3'].flatMap(controller =>
      ['profile.json', 'left.glb', 'right.glb'].map(file => controller + '/' + file))
  ].map(name => '/assets/xr/profiles/' + name)
];
const TYPES = { jpg: 'image/jpeg', png: 'image/png', json: 'application/json', glb: 'model/gltf-binary', gltf: 'model/gltf+json' };

function stationUrl(env) {
  const url = new URL(configuredModuleUrl(env, 'STATION_MODULE_URL', 'STATION_NOT_CONFIGURED', 'station page'));
  if (!url.pathname.endsWith('/station.html')) throw new Error('Expected the GraphysX station page');
  url.search = '?live=core';
  url.hash = '';
  return url;
}

function unavailable(res, error) {
  const missing = error?.status === 404 && error.code === 'STATION_NOT_CONFIGURED';
  return res.status(missing ? 404 : 502).type('text/plain').send(missing
    ? 'La station n’est pas configurée.' : 'La station est indisponible.');
}

async function read(url, type, limit, fetchWithTimeout) {
  const response = await fetchWithTimeout(url.href, FETCH_OPTIONS, 15_000);
  const actual = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const binaryModel = type.startsWith('model/') && actual === 'application/octet-stream';
  if (!response.ok || (actual !== type && !binaryModel)) {
    await response.body?.cancel();
    throw new Error('Unexpected station resource');
  }
  return readAsset(response, limit);
}

// The Vite entry and its modulepreloads form the allowlist for this build.
// Keep sibling filenames intact so relative imports resolve inside the relay.
function stationPage(html) {
  const files = new Set();
  const page = html.replace(/\b(src|href)="(\/assets\/[\w.-]+\.js)"/g, (_, attr, path) => {
    files.add(path);
    return attr + '="/api/station' + path + '"';
  }).replace(/<a\b[^>]*data-param="demo"[^>]*>[^<]*<\/a>/g, '');
  // A missing file on a static host can return the site index with HTTP 200.
  if (!page.includes('id="station-canvas"') || !/<script\b[^>]*src="\/api\/station\/assets\/station-[\w-]+\.js"/.test(page)
      || files.size > 32 || /\b(?:src|href)="(?!\/api\/station\/assets\/|data:image\/|\?)/.test(page)) {
    throw new Error('Unexpected station page');
  }
  return { page, files };
}

function register({ app, env = process.env, fetchWithTimeout = require('../../src/services/voice/transport').fetchWithTimeout }) {
  let scripts = new Set();
  app.get('/station', ownerOnly, async (req, res) => {
    res.set('Cache-Control', PRIVATE);
    const { live, intro, view } = req.query;
    if (Object.keys(req.query).some(key => !['live', 'intro', 'view'].includes(key)) ||
        (live !== undefined && live !== 'core') || (intro !== undefined && intro !== '0') ||
        (view !== undefined && view !== 'station')) return res.sendStatus(400);
    try {
      const url = stationUrl(env);
      // GraphysX reads window.location.search, not the upstream request URL.
      if (!live) return res.redirect('/station?live=core' + (intro ? '&intro=0' : '') + (view ? '&view=station' : ''));
      const html = await read(url, 'text/html', PAGE_LIMIT, fetchWithTimeout);
      const { page, files } = stationPage(html.toString('utf8'));
      scripts = new Set(Array.from(files, file => new URL(file, url).href));
      return res.set({ 'Content-Security-Policy': POLICY, 'Permissions-Policy': 'xr-spatial-tracking=(self)' })
        .type('html').send(page);
    } catch (error) { return unavailable(res, error); }
  });

  app.get('/api/station/assets/:file', ownerOnly, (req, res) => {
    res.set('Cache-Control', PRIVATE);
    if (Object.keys(req.query).length) return res.sendStatus(400);
    try {
      const source = stationUrl(env).origin + '/assets/' + req.params.file;
      if (!scripts.has(source)) return res.sendStatus(404);
      // Keep only the build allowlist across requests. A shared relay instance
      // would cache the script and fall back to stale bytes on upstream failure.
      const relay = createScriptRelay({
        resolveUrl: () => source, requireScriptType: true, maxBytes: SCRIPT_LIMIT,
        cacheControl: PRIVATE, unavailable,
        fetchWithTimeout: (src, _, ms) => fetchWithTimeout(src, FETCH_OPTIONS, ms)
      });
      return relay(req, res);
    } catch (error) { return unavailable(res, error); }
  });

  app.get(ASSETS, ownerOnly, async (req, res) => {
    res.set('Cache-Control', PRIVATE);
    if (Object.keys(req.query).length || !ASSETS.includes(req.path)) return res.sendStatus(400);
    try {
      const type = TYPES[req.path.split('.').pop()];
      const body = await read(new URL(req.path, stationUrl(env)), type, ASSET_LIMIT, fetchWithTimeout);
      return res.set({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'" }).send(body);
    } catch (error) { return unavailable(res, error); }
  });
}

module.exports = { register, PAGE_LIMIT, SCRIPT_LIMIT, ASSET_LIMIT };
