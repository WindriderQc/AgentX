'use strict';

// Pictures beside Nestor (#166, #168). The model never supplies a URL or a
// path: an image block carries a source and search words, and Core resolves
// them to something it can vouch for.
//
// - web: an approved Family picture or SearXNG image search. The browser loads the https
//   image directly without a referrer; Famille searches with strict SafeSearch. The WebXR
//   station, which draws only from this origin, gets it through Core once it was shown.
// - photos / media: the Data process's file index finds a household image by
//   name under a configured canonical root; Core serves the file from its own
//   read-only mount of that root, never from anywhere else.
// - generated: a picture the OpenClaw agent made with its own image tool and
//   cited as MEDIA:<path>. Core relays it from the gateway's read-only media
//   route (integrations/openclaw/super-dad-memory/media.js); the model cannot
//   request it with a show block.

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const { fetchData } = require('../../src/services/dataServiceClient');
const { animalSearchQuery } = require('./family-picture-lookup');

const FILE_SOURCES = Object.freeze(['photos', 'media']);
const IMAGE_TYPES = Object.freeze({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' });
const IMAGE_PREFERENCE = Object.freeze({ jpg: 3, jpeg: 3, webp: 2, png: 2, gif: 1 });
const LIMITS = Object.freeze({ query: 200, candidates: 25, timeoutMs: 8000, terms: 4 });
const SOURCE_LABELS = Object.freeze({ web: 'Internet', photos: 'Family photos', media: 'Household media', generated: 'Generated image' });
const MAX_GENERATED_BYTES = 20 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const MAX_SHOWN_WEB = 60;

function parseRoots(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return Object.fromEntries(FILE_SOURCES
      .filter(source => typeof parsed[source] === 'string' && path.posix.isAbsolute(parsed[source]))
      .map(source => [source, path.posix.normalize(parsed[source]).replace(/\/+$/, '') || '/']));
  } catch { return {}; }
}

function listSetting(value, fallback) {
  const items = String(value ?? fallback).split(',').map(item => item.trim()).filter(Boolean);
  return new Set(items);
}

function extensionOf(file) {
  return path.extname(String(file || '')).slice(1).toLowerCase();
}

// Filenames rarely match a whole sentence: try the phrase, then its longest words.
function searchTerms(query) {
  const phrase = String(query || '').trim().slice(0, LIMITS.query);
  const words = [...new Set(phrase.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])]
    .sort((left, right) => right.length - left.length).slice(0, LIMITS.terms);
  return [...new Set([phrase, ...words])].filter(Boolean);
}

function httpsImage(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

// A web picture is fetched for editing only from a public address: never loopback, the LAN,
// link-local, carrier-grade NAT, multicast or their IPv4-mapped IPv6 forms.
function publicAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return publicAddress(mapped[1]);
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  if (!net.isIPv6(address)) return false;
  const lower = address.toLowerCase();
  return !(lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower));
}

function publicPictureUrl(value) {
  if (typeof value !== 'string') return '';
  const href = httpsImage(value);
  if (!href) return '';
  const host = new URL(href).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return publicAddress(host) ? href : '';
  return host.includes('.') && !/(^|\.)(localhost|local|internal|home\.arpa)$/.test(host) ? href : '';
}

function pictureName(value) {
  if (typeof value !== 'string' || value.length > LIMITS.query) return '';
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[‘’ʼ]/g, "'")
    .replace(/[‐‑]/g, '-').trim().replace(/\s+/g, ' ');
}

// Select only an explicitly named public catalogue item. The label is
// checked locally and must never be sent to a search provider.
function publicPhotoSelection(text) {
  const value = pictureName(text).replace(/[.!?]+$/, '');
  if (!/\b(?:web|public|publique|catalogue|catalog)\b/.test(value)) return '';
  const parts = value.split(/[.!?]+/).map(s => s.trim());
  if (parts.length > 2 || (parts.length === 2
      && !/^(?:utilise (?:uniquement|seulement) la source web|use only the web source)$/.test(parts[1]))) return '';
  const fr = /^(?:montre-moi|affiche(?:-moi)?) (?:la |une |l')(?:photo(?:graphie)?|image)(?: publique| web)? (?:de |d'|du )(?:(?:la|le) |l')?(.+?)(?: du catalogue(?: web)?(?: public)?| sur le web)?$/;
  const en = /^(?:show me|display) (?:a|an|the) (?:public )?(?:web )?(?:photo(?:graph)?|picture|image) of (?:the )?(.+?)(?: from the (?:public )?(?:web )?catalog(?:ue)?)?$/;
  return (fr.exec(parts[0]) || en.exec(parts[0]))?.[1] || '';
}

function familyPublicPictures(value) {
  const pictures = new Map();
  if (!value) return pictures;
  let entries;
  try { entries = JSON.parse(value); } catch { return pictures; }
  if (!Array.isArray(entries)) return pictures;
  for (const entry of entries) {
    if (!Array.isArray(entry?.names) || typeof entry.credit !== 'string') continue;
    const url = publicPictureUrl(entry.url), origin = publicPictureUrl(entry.origin), originTitle = entry.credit.trim();
    if (!url || !origin || !originTitle || originTitle.length > 200) continue;
    const image = { url, origin, originTitle };
    for (const name of new Set(entry.names.map(pictureName))) {
      if (!name) continue;
      // A label must identify exactly one picture, in either language.
      pictures.set(name, pictures.has(name) ? null : image);
    }
  }
  return pictures;
}

function householdImageMount(env = process.env) {
  return { roots:parseRoots(env.HOUSEHOLD_IMAGE_ROOTS_JSON), mountBase:path.resolve(String(env.HOUSEHOLD_IMAGE_MOUNT_BASE || '/mnt/household')) };
}

// Settings are read on each use, like the rest of Household's optional services.
function createVisuals({ env = process.env, fetchImpl = (...args) => globalThis.fetch(...args), dataFetch = fetchData, logger = null, lookup = (host) => dns.lookup(host, { all: true, verbatim: true }) } = {}) {
  let lastPictureSetting, pictures = new Map();
  // An explicitly configured but unreadable catalogue cannot enable free-text searches.
  const reviewedFamilyPicturesEnabled = () => Boolean(env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON?.trim());
  function reviewedPictures() {
    const setting = env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON;
    if (setting !== lastPictureSetting) {
      pictures = familyPublicPictures(setting);
      lastPictureSetting = setting;
    }
    return pictures;
  }
  const settings = () => ({
    searxng: String(env.SEARXNG_URL || '').trim().replace(/\/+$/, ''),
    ...householdImageMount(env),
    familySources: listSetting(env.HOUSEHOLD_IMAGE_FAMILY_SOURCES, 'web,photos,media,generated'),
    gateway: env.OPENCLAW_GATEWAY_URL && env.OPENCLAW_GATEWAY_TOKEN
      ? { url: String(env.OPENCLAW_GATEWAY_URL).replace(/^ws/, 'http'), token: String(env.OPENCLAW_GATEWAY_TOKEN) } : null
  });

  // Only an absolute image path inside a harness media directory is relayed.
  const generatedRef = value => {
    const ref = String(value || '');
    return path.posix.isAbsolute(ref) && !ref.includes('\0') && !ref.split('/').includes('..')
      && /\/media\//.test(ref) && IMAGE_TYPES[extensionOf(ref)] ? ref : '';
  };
  const generatedAllowed = family => Boolean(settings().gateway) && (!family || settings().familySources.has('generated'));

  function mounted(source, { roots, mountBase } = settings()) {
    try { return Boolean(roots[source]) && fs.statSync(path.join(mountBase, source)).isDirectory(); }
    catch { return false; }
  }

  function sources({ family = false } = {}) {
    const { searxng, familySources } = settings();
    const available = [];
    if (searxng || (family && [...reviewedPictures().values()].some(Boolean))) available.push('web');
    for (const source of FILE_SOURCES) if (mounted(source)) available.push(source);
    return family ? available.filter(source => familySources.has(source)) : available;
  }

  function publicWebHint(requestText) {
    const subject = publicPhotoSelection(requestText);
    if (!/^[\p{L}\p{N}][\p{L}\p{N} '-]{0,63}$/u.test(subject) || !settings().familySources.has('web')
        || !reviewedPictures().get(subject)) return '';
    return 'The user explicitly selected an existing reviewed public photo. Include this exact image block: '
      + '<show kind="image" source="web" title="' + subject + '">' + subject + '</show>. Only the browser can confirm display.';
  }

  async function fromWeb(query, { family, language, title, requestText }) {
    if (family && reviewedFamilyPicturesEnabled()) {
      const label = pictureName(query);
      const pictures = reviewedPictures();
      const reviewed = pictures.get(label);
      if (reviewed) return reviewed;
      // Some Family replies repeat the selected subject in the title and add a
      // photo caption after a comma. Only the reviewed URL can satisfy this form.
      const caption = /^([^,;:<>]+),\s+(?:photo(?:graph(?:ie)?)?|picture)\s+(?:de\b|du\b|des\b|d'|of\b)/.exec(label);
      if (caption && !pictures.has(label)) {
        const subject = caption[1].trim();
        const heading = pictureName(title);
        const selected = pictures.get(subject);
        if (selected && (heading === subject || (!pictures.has(heading)
            && heading.replace(/^(?:(?:la|le|les|the) |l')/, '') === subject))) return selected;
      }
      const requested = publicPhotoSelection(requestText);
      if (requested && !pictures.has(label) && label.startsWith(requested + ' ')) {
        const heading = pictureName(title), selected = pictures.get(requested);
        const titled = pictures.has(heading) ? pictures.get(heading)
          : pictures.get(heading.replace(/^(?:(?:la|le|les|the) |l')/, ''));
        if (selected && titled === selected) return selected;
      }
      query = animalSearchQuery(label, language);
      if (!query) return null;
    }
    const { searxng } = settings();
    if (!searxng) return null;
    const params = new URLSearchParams({ q: query, format: 'json', categories: 'images',
      safesearch: family ? '2' : '1', language: language === 'en' ? 'en' : 'fr' });
    const response = await fetchImpl(`${searxng}/search?${params}`, { signal: AbortSignal.timeout(LIMITS.timeoutMs) });
    if (!response.ok) throw new Error(`SearXNG ${response.status}`);
    const body = await response.json();
    for (const result of (body.results || []).slice(0, LIMITS.candidates)) {
      const url = httpsImage(result.img_src);
      if (url) return { url, origin: httpsImage(result.url) || '', originTitle: String(result.title || '').slice(0, 200) };
    }
    return null;
  }

  // Only a file the index places under the configured root, with an image
  // extension, maps to Core's own mount of that root.
  function relativeImage(source, recordPath) {
    const root = settings().roots[source];
    const normalized = path.posix.normalize(String(recordPath || '').replace(/\\/g, '/'));
    if (!root || !IMAGE_TYPES[extensionOf(normalized)]) return '';
    const relative = path.posix.relative(root, normalized);
    return relative && !relative.startsWith('..') && !path.posix.isAbsolute(relative) ? relative : '';
  }

  async function fromFiles(source, query, { family }) {
    for (const term of searchTerms(query)) {
      const params = new URLSearchParams({ category: 'media', root: settings().roots[source], search: term,
        includeDirname: 'true', extensions: Object.keys(IMAGE_TYPES).join(','), limit: String(LIMITS.candidates) });
      const { response, body } = await dataFetch('/api/v1/storage/files/browse', { query: params.toString(), timeoutMs: LIMITS.timeoutMs });
      if (!response.ok) throw new Error(`Data ${response.status}`);
      const candidates = [...(body?.data?.files || [])].sort((left, right) =>
        (IMAGE_PREFERENCE[extensionOf(right.path)] || 0) - (IMAGE_PREFERENCE[extensionOf(left.path)] || 0)
        || (Number(right.size) || 0) - (Number(left.size) || 0));
      for (const file of candidates) {
        const relative = relativeImage(source, file.path);
        if (!relative) continue;
        const params = new URLSearchParams({ source, path: relative });
        return { url: `/api/voice-personas/${family ? 'family' : 'private'}/visuals/file?${params}`,
          origin: '', originTitle: relative.split('/').slice(-2).join(' / ') };
      }
    }
    return null;
  }

  // Resolves an image block in place, so the turn's display keeps the result.
  async function present(block, { family = false, language = 'fr', ephemeral = false, requestText } = {}) {
    if (block?.kind !== 'image') return block;
    if (block.source === 'generated') {
      const ref = generatedAllowed(family) ? generatedRef(block.ref) : '';
      delete block.ref;
      block.status = ref ? 'found' : 'missing';
      block.image = ref ? { url: `/api/voice-personas/${family ? 'family' : 'private'}/visuals/generated?${new URLSearchParams({ path: ref })}`,
        origin: '', originTitle: '', sourceLabel: SOURCE_LABELS.generated } : null;
      return block;
    }
    const allowed = sources({ family });
    const source = allowed.includes(block.source) ? block.source : '';
    block.source = source;
    let found = null;
    try {
      if (source === 'web') found = await fromWeb(block.body, { family, language, title: block.title, requestText });
      else if (FILE_SOURCES.includes(source)) found = await fromFiles(source, block.body, { family });
    } catch (error) {
      logger?.warn?.('Household image lookup failed', ephemeral ? { source, code: 'EPHEMERAL_LOOKUP_FAILED' } : { source, error: error.message });
    }
    if (found && source === 'web' && !family) rememberWeb(found.url);
    block.status = found ? 'found' : 'missing';
    block.image = found ? { ...found, sourceLabel: SOURCE_LABELS[source] || source } : null;
    return block;
  }

  // The real file behind a photo/media picture, only inside Core's mount of an allowed root.
  function localFile(source, relative, { family }) {
    if (!FILE_SOURCES.includes(source) || !sources({ family }).includes(source)) return null;
    const type = IMAGE_TYPES[extensionOf(relative)];
    if (!type || relative.includes('\0') || path.posix.isAbsolute(relative)) return null;
    const root = path.join(settings().mountBase, source);
    try {
      const realRoot = fs.realpathSync(root);
      const file = fs.realpathSync(path.join(root, relative));
      return file.startsWith(realRoot + path.sep) && fs.statSync(file).isFile() ? { file, type } : null;
    } catch { return null; }
  }

  function sendFile(req, res, { family }) {
    const notFound = () => res.status(404).json({ status: 'error', code: 'HOUSEHOLD_IMAGE_NOT_FOUND', message: 'Image unavailable' });
    const found = localFile(String(req.query.source || ''), String(req.query.path || ''), { family });
    if (!found) return notFound();
    const { file, type } = found;
    res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(file).on('error', () => { if (!res.headersSent) notFound(); else res.destroy(); }).pipe(res);
  }

  // A generated picture relayed from the gateway's read-only media route, or null.
  async function fetchGenerated(ref) {
    const { gateway } = settings();
    const url = new URL('/api/nestor/media', gateway.url);
    url.searchParams.set('path', ref);
    const upstream = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(LIMITS.timeoutMs),
      headers: { Authorization: `Bearer ${gateway.token}` } });
    const type = String(upstream.headers.get('content-type') || '').split(';')[0].trim();
    if (!upstream.ok || !Object.values(IMAGE_TYPES).includes(type)) return null;
    const bytes = Buffer.from(await upstream.arrayBuffer());
    return bytes.length > MAX_GENERATED_BYTES ? null : { type, bytes };
  }

  async function sendGenerated(req, res, { family }) {
    const notFound = () => res.status(404).json({ status: 'error', code: 'HOUSEHOLD_IMAGE_NOT_FOUND', message: 'Image unavailable' });
    const ref = generatedAllowed(family) ? generatedRef(req.query.path) : '';
    if (!ref) return notFound();
    try {
      const fetched = await fetchGenerated(ref);
      if (!fetched) return notFound();
      const { type, bytes } = fetched;
      // Every generated picture shown to the family is also kept, full quality, in the image archive.
      void require('../../src/services/imageArchive').defaultArchive().store({ bytes, name: path.posix.basename(ref), origin: 'generated',
        context: { ref, space: family ? 'family' : 'personal' } }).catch(error => logger?.warn?.('Generated image archive failed', { error: error.message }));
      res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return res.end(bytes);
    } catch (error) {
      logger?.warn?.('Generated image relay failed', { error: error.message });
      return notFound();
    }
  }

  // A web picture on this origin, for the headset (station-voice.js): only an address this module
  // found and showed since it started, never one the caller chose.
  const shownWeb = new Set();
  function rememberWeb(href) {
    shownWeb.delete(href); shownWeb.add(href);
    if (shownWeb.size > MAX_SHOWN_WEB) shownWeb.delete(shownWeb.values().next().value);
  }
  async function sendWeb(req, res) {
    const notFound = () => res.status(404).json({ status: 'error', code: 'HOUSEHOLD_IMAGE_NOT_FOUND', message: 'Image unavailable' });
    const href = typeof req.query.url === 'string' ? req.query.url : '';
    if (!shownWeb.has(href)) return notFound();
    try {
      const bytes = await fetchWeb(href), type = require('../../src/services/imageArchive').sniff(bytes);
      if (!Object.values(IMAGE_TYPES).includes(type)) return notFound();
      res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'" });
      return res.end(bytes);
    } catch (error) {
      logger?.warn?.('Web picture relay failed', { error: error.message });
      return notFound();
    }
  }

  async function fetchWeb(href) {
    const url = new URL(httpsImage(href) || 'invalid:');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host);
    if (!addresses.length || !addresses.every(entry => publicAddress(entry.address))) throw new Error('Picture address is not public');
    const response = await fetchImpl(url.href, { redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(LIMITS.timeoutMs) });
    const declared = Number(response.headers.get('content-length') || 0);
    if (!response.ok || declared > MAX_REFERENCE_BYTES) throw new Error(`Picture unavailable (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_REFERENCE_BYTES) throw new Error('Picture too large');
    return bytes;
  }

  // The bytes of a picture Core showed, read back from where Core resolved it (#1026).
  // Only addresses this module produced are accepted; anything else is refused.
  async function bytesFor(image, { family = false } = {}) {
    const href = String(image?.url || '');
    if (/^https:/i.test(href)) return fetchWeb(href);
    const local = /^\/api\/voice-personas\/(?:family|private)\/visuals\/(file|generated)\?(.*)$/.exec(href);
    if (!local) throw new Error('Unknown picture address');
    const query = new URLSearchParams(local[2]);
    if (local[1] === 'file') {
      const found = localFile(query.get('source') || '', query.get('path') || '', { family });
      if (!found || fs.statSync(found.file).size > MAX_REFERENCE_BYTES) throw new Error('Picture file unavailable');
      return fs.promises.readFile(found.file);
    }
    const ref = generatedAllowed(family) ? generatedRef(query.get('path')) : '';
    const fetched = ref ? await fetchGenerated(ref) : null;
    if (!fetched) throw new Error('Generated picture unavailable');
    return fetched.bytes;
  }

  function register(router) {
    router.get('/private/visuals/file', (req, res) => sendFile(req, res, { family: false }));
    router.get('/family/visuals/file', (req, res) => sendFile(req, res, { family: true }));
    router.get('/private/visuals/web', sendWeb);
    router.get('/private/visuals/generated', (req, res) => sendGenerated(req, res, { family: false }));
    router.get('/family/visuals/generated', (req, res) => sendGenerated(req, res, { family: true }));
  }

  return { sources, present, reviewedFamilyPicturesEnabled, publicPhotoSelection, publicWebHint,
    hasReviewedFamilyPicture: label => Boolean(reviewedPictures().get(pictureName(label))), register, sendFile, sendGenerated, sendWeb, bytesFor };
}

module.exports = { createVisuals, searchTerms, parseRoots, publicAddress, IMAGE_TYPES, SOURCE_LABELS, householdImageMount };
