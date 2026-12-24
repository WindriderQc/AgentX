'use strict';

// The instance chooses one Immich directory. Browser requests cannot widen it.
const fs = require('node:fs');
const path = require('node:path');
const { createImmichClient, photoError } = require('./immichClient');
const { UUID, fold } = require('./photoFilters');
const { conversationGrant, conversationSelection, lookupOwnerPhoto, verifyOwnerPhoto } = require('./conversationPhotoLibrary');
const pending = fold(require('./photoService').REVIEW_PENDING_TAG);
const missing = () => photoError(404, 'PHOTOS_NOT_FOUND', 'No such approved photo');
const fail = () => photoError(503, 'PHOTO_FRAME_NOT_CONFIGURED', 'Photo frame is not configured');

function loadFrameConfig(env = process.env) {
  if (!env.AGENTX_INSTANCE_ROOT) return null;
  const file = path.join(env.AGENTX_INSTANCE_ROOT, 'config/photo-frame.json');
  let raw;
  try {
    if (fs.statSync(file).size > 4096) throw fail();
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fail();
  }
  const prefix = raw?.originalPathPrefix;
  if (raw?.version !== 1 || typeof prefix !== 'string' || prefix.length > 1024
    || !prefix.startsWith('/') || prefix === '/' || prefix.includes('\\') || prefix.includes('\0')
    || path.posix.normalize(prefix) !== prefix || prefix.endsWith('/')) throw fail();
  const seconds = (value, fallback, min) => {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < min || value > 3600) throw fail();
    return value;
  };
  if (raw.albumId !== undefined && !UUID.test(raw.albumId)) throw fail();
  if (raw.source !== undefined && !['directory-and-album', 'album'].includes(raw.source)) throw fail();
  if (raw.source === 'album' && !raw.albumId) throw fail();
  const grant = raw.conversationLookupEnabled === undefined && conversationGrant(raw.conversationLookup);
  return { prefix, ...(raw.conversationLookupEnabled === true && raw.conversationLookup === undefined && { conversationLookupEnabled: true }),
    ...(grant && { conversationLookup: grant }),
    ...(raw.conversationLookupScreens === true && { conversationLookupScreens: true }),
    ...(raw.conversationLookupMode === 'frame-only' && { conversationLookupMode: 'frame-only' }),
    ...(raw.albumId ? { albumId: raw.albumId } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    idleSeconds: seconds(raw.idleSeconds, 120, 30), intervalSeconds: seconds(raw.intervalSeconds, 30, 5) };
}

function createPhotoFrameService({ client = createImmichClient(), config = () => loadFrameConfig(),
  processingConfig = () => require('./photoProcessingConfig').loadProcessingConfig() } = {}) {
  function settings() {
    const value = config();
    if (!value || !client.settings().enabled) throw fail();
    return value;
  }
  function conversationSettings() {
    const value = conversationSelection(settings(), processingConfig, client.settings().url);
    if (!value) throw fail();
    return value;
  }
  function requireGrant(grantKey) {
    const value = conversationSettings();
    if (grantKey !== value.grantKey) throw missing();
    return value;
  }
  // Also verify upstream results: a prefix without its slash must not match a sibling.
  function eligible(asset) {
    return asset && typeof asset.id === 'string' && UUID.test(asset.id) && asset.type === 'IMAGE'
      && asset.visibility === 'timeline' && !asset.isTrashed && !asset.isOffline;
  }
  function eligibleInScope(asset, value) {
    if (!eligible(asset)) return false;
    if (!value.privateLibraryId) return true;
    return asset.isTrashed === false && asset.isOffline === false && typeof asset.libraryId === 'string'
      && UUID.test(asset.libraryId) && asset.libraryId.toLowerCase() !== value.privateLibraryId;
  }
  async function allowed(asset, value) {
    if (!eligibleInScope(asset, value)) return false;
    if (value.privateLibraryId && (!Array.isArray(asset.tags)
      || asset.tags.some(tag => typeof tag?.value !== 'string' || fold(tag.value) === pending))) return false;
    if (value.source !== 'album' && typeof asset.originalPath === 'string' && asset.originalPath.startsWith(value.prefix + '/')
      && path.posix.normalize(asset.originalPath) === asset.originalPath) return true;
    if (!value.albumId) return false;
    const result = await client.json('/search/metadata', { method: 'POST', body: { size: 1,
      filter: { ...frameFilter({ ...value, source: 'album' }), id: { eq: asset.id } } } });
    const items = result?.assets?.items;
    return Array.isArray(items) && items.length === 1 && items[0].id === asset.id && eligibleInScope(items[0], value);
  }
  function frameFilter(value) {
    const scope = value.source === 'album' ? { albumIds: { any: [value.albumId] } }
      : value.albumId ? { or: [{ originalPath: { startsWith: value.prefix + '/' } }, { albumIds: { any: [value.albumId] } }] }
      : { originalPath: { startsWith: value.prefix + '/' } };
    return { ...scope, ...(value.privateLibraryId && { libraryId: { ne: value.privateLibraryId } }), type: { eq: 'IMAGE' },
      visibility: { eq: 'timeline' }, isOffline: { eq: false }, trashedAt: { eq: null } };
  }
  async function reference(id, value) {
    if (typeof id !== 'string' || !UUID.test(id)) throw photoError(400, 'PHOTOS_BAD_REQUEST', 'Invalid image');
    const asset = await client.json('/assets/' + id);
    if (String(asset?.id).toLowerCase() !== id.toLowerCase() || !await allowed(asset, value)) {
      throw photoError(404, 'PHOTOS_NOT_FOUND', 'Photo frame has no such image');
    }
    return { id, src: '/api/photos/frame/' + id + '/image' };
  }
  return {
    reference: id => reference(id, settings()),
    status() {
      try {
        const value = settings();
        return { enabled: true, idleSeconds: value.idleSeconds, intervalSeconds: value.intervalSeconds };
      } catch { return { enabled: false }; }
    },
    async next(exclude, recent) {
      const value = settings();
      if (exclude !== undefined && (typeof exclude !== 'string' || !UUID.test(exclude))) throw photoError(400, 'PHOTOS_BAD_REQUEST', 'Invalid previous image');
      if (recent !== undefined && (typeof recent !== 'string' || recent.length > 7400))
        throw photoError(400, 'PHOTOS_BAD_REQUEST', 'Invalid recent images');
      const seen = recent ? recent.split(',') : [];
      if (seen.length > 200 || seen.some(id => !UUID.test(id)))
        throw photoError(400, 'PHOTOS_BAD_REQUEST', 'Invalid recent images');
      const ordered = [...new Set(seen.map(id => id.toLowerCase()))];
      // A native random sample larger than the recent set contains an unseen
      // candidate when one exists. Exhausted small pools use least-recently seen.
      const size = ordered.length + 1;
      const filter = frameFilter(value);
      if (exclude) filter.id = { ne: exclude };
      const rows = await client.json('/search/random', { method: 'POST', body: { size, filter } });
      if (!Array.isArray(rows) || rows.length > size || rows.some(row => !eligible(row))
        || new Set(rows.map(row => row.id.toLowerCase())).size !== rows.length
        || rows.some(row => exclude && row.id.toLowerCase() === exclude.toLowerCase())) {
        throw photoError(502, 'PHOTO_FRAME_INVALID_RESULT', 'Photo frame received an invalid image');
      }
      const rank = new Map(ordered.map((id, index) => [id, index]));
      const asset = rows.find(row => !rank.has(row.id.toLowerCase()))
        || rows.reduce((oldest, row) => !oldest || rank.get(row.id.toLowerCase()) < rank.get(oldest.id.toLowerCase()) ? row : oldest, null);
      if (asset && !await allowed(asset, value)) {
        throw photoError(502, 'PHOTO_FRAME_INVALID_RESULT', 'Photo frame received an invalid image');
      }
      return asset ? { id: asset.id, src: '/api/photos/frame/' + asset.id + '/image' } : null;
    },
    async lookup(query, signal, language = 'fr', exclude) {
      const value = conversationSettings();
      if (exclude !== undefined && (value.conversationLookupMode !== 'frame-only'
        || typeof exclude !== 'string' || !UUID.test(exclude))) throw fail();
      const scope = settings => ({ ...frameFilter(settings), ...(exclude && { id: { ne: exclude } }) });
      if (typeof query !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} '\-]{0,79}$/u.test(query)) {
        throw photoError(400, 'PHOTOS_BAD_REQUEST', 'Invalid photo search');
      }
      signal?.throwIfAborted();
      if (value.source === 'owner-library') {
        const found = await lookupOwnerPhoto(client, value.ownerId, query, signal);
        requireGrant(value.grantKey);
        return found && { id: found.id, grantKey: value.grantKey };
      }
      const filter = { ...scope(value), originalFileName: { like: query } };
      const result = await client.json('/search/metadata', { method: 'POST', body: { size: 1, filter } });
      let rows = result?.assets?.items;
      // Only a clean filename miss can start a similarity search. Never
      // search the whole library and then filter its best result locally.
      const ranked = value.conversationLookupMode === 'frame-only' && Array.isArray(rows) && rows.length === 0;
      if (ranked) {
        signal?.throwIfAborted();
        const active = conversationSettings();
        if (active.conversationLookupMode !== 'frame-only') throw fail();
        const answer = await client.json('/search/smart', { method: 'POST', body: {
          size: 1, filter: scope(active), query, language: language === 'en' ? 'en' : 'fr'
        } });
        rows = answer?.assets?.items;
      }
      if (!Array.isArray(rows) || rows.length > 1) {
        throw photoError(502, 'PHOTO_FRAME_INVALID_RESULT', 'Photo frame received an invalid result');
      }
      if (!rows.length || !eligibleInScope(rows[0], value) || rows[0].id.toLowerCase() === exclude?.toLowerCase()) return null;
      signal?.throwIfAborted();
      const current = await client.json('/assets/' + rows[0].id);
      signal?.throwIfAborted();
      const active = conversationSettings();
      if (current?.id !== rows[0].id || active.grantKey !== value.grantKey
        || ((ranked || exclude) && active.conversationLookupMode !== 'frame-only')
        || (!ranked && (typeof current.originalFileName !== 'string'
          || !current.originalFileName.toLowerCase().includes(query.toLowerCase())))
        || !await allowed(current, active)) return null;
      requireGrant(value.grantKey);
      return { id: current.id, grantKey: value.grantKey, ...(ranked && { ranked: true }) };
    },
    async image(id) {
      await reference(id, settings());
      return client.image('/assets/' + id + '/thumbnail?size=preview');
    },
    async conversationImage(id, grantKey) {
      const value = requireGrant(grantKey);
      if (typeof id !== 'string' || !UUID.test(id)) throw missing();
      if (value.source === 'owner-library') await verifyOwnerPhoto(client, value.ownerId, id);
      else await reference(id, value);
      requireGrant(grantKey);
      const preview = await client.image('/assets/' + id + '/thumbnail?size=preview');
      const clean = await require('./conversationPreview').encode(preview);
      // The image may have left its source, or its grant changed, during download or conversion.
      const after = requireGrant(grantKey);
      if (after.source === 'owner-library') await verifyOwnerPhoto(client, after.ownerId, id);
      else await reference(id, after);
      return clean;
    },
  };
}

module.exports = { createPhotoFrameService, loadFrameConfig, FRAME_PHOTO_ID: UUID };
