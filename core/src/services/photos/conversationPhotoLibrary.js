'use strict';

const { createHash } = require('node:crypto');
const { UUID, fold } = require('./photoFilters');
const { photoError } = require('./immichClient');

const visible = ['timeline', 'archive', 'hidden'];
const invalid = () => photoError(502, 'PHOTO_FRAME_INVALID_RESULT', 'Invalid photo provider response');

function conversationGrant(grant) {
  if (grant?.enabled !== true || Array.isArray(grant)
    || Object.keys(grant).some(key => !['enabled', 'source', 'albumId', 'ownerId'].includes(key))) return null;
  if (grant.source === 'owner-library') {
    if (grant.albumId !== undefined || typeof grant.ownerId !== 'string' || !UUID.test(grant.ownerId)) return null;
    return { enabled: true, source: 'owner-library', ownerId: grant.ownerId.toLowerCase() };
  }
  if ((grant.source === undefined || grant.source === 'album') && grant.ownerId === undefined
      && typeof grant.albumId === 'string' && UUID.test(grant.albumId)) {
    return { enabled: true, albumId: grant.albumId.toLowerCase() };
  }
  return null;
}

// One explicit selection only. A broad grant is never a fallback for
// a missing or empty frame selection. Keep its identity inside Core.
function conversationSelection(value, processingConfig, provider) {
  let selection;
  if (value.conversationLookupEnabled === true && value.conversationLookup === undefined) {
    // The frame scope keeps its frame-only mode, part of the grant: a change of mode revokes previews.
    selection = { prefix: value.prefix, source: value.source || 'directory-and-album', albumId: value.albumId,
      ...(value.conversationLookupMode === 'frame-only' && { conversationLookupMode: 'frame-only' }) };
  } else if (value.conversationLookupEnabled === undefined) {
    const grant = conversationGrant(value.conversationLookup);
    if (grant?.source === 'owner-library') selection = { source: 'owner-library', ownerId: grant.ownerId };
    else if (grant?.albumId) {
      let libraryId;
      try { libraryId = processingConfig()?.libraryId; } catch { return null; }
      if (typeof libraryId !== 'string' || !UUID.test(libraryId)) return null;
      selection = { source: 'album', albumId: grant.albumId, privateLibraryId: libraryId.toLowerCase() };
    }
  }
  if (!selection) return null;
  const grantKey = createHash('sha256').update(JSON.stringify([provider, selection])).digest('hex');
  return { ...selection, grantKey };
}

function owned(row, ownerId) {
  return typeof row?.id === 'string' && UUID.test(row.id) && typeof row.ownerId === 'string' && row.ownerId.toLowerCase() === ownerId
    && row.type === 'IMAGE' && visible.includes(row.visibility) && row.isOffline === false && row.isTrashed === false;
}

async function checkOwner(client, ownerId) {
  const account = await client.json('/users/me');
  if (typeof account?.id !== 'string' || account.id.toLowerCase() !== ownerId) {
    throw photoError(503, 'PHOTO_FRAME_NOT_CONFIGURED', 'The configured photo account is unavailable');
  }
}

async function lookupOwnerPhoto(client, ownerId, name, signal) {
  await checkOwner(client, ownerId);
  const filter = { originalFileName: { like: name }, type: { eq: 'IMAGE' }, visibility: { in: visible },
    isOffline: { eq: false }, trashedAt: { eq: null } };
  // Immich can return partner assets. Use its cursor and verify ownership
  // locally since the v3.3.3 search filter has no ownerId field.
  let cursor;
  const seen = new Set();
  let checked = 0;
  do {
    signal?.throwIfAborted();
    const result = await client.json('/search/metadata', { method: 'POST', body: { size: 50, filter, ...(cursor && { cursor }) } });
    const page = result?.assets;
    if (!Array.isArray(page?.items) || page.items.length > 50) throw invalid();
    for (const row of page.items) {
      if (!owned(row, ownerId) || typeof row.originalFileName !== 'string' || !fold(row.originalFileName).includes(fold(name))) continue;
      signal?.throwIfAborted();
      if (++checked > 50) throw photoError(503, 'PHOTO_LOOKUP_INCOMPLETE', 'Photo search could not be completed');
      const current = await client.json('/assets/' + row.id);
      if (owned(current, ownerId) && current.id.toLowerCase() === row.id.toLowerCase()
          && typeof current.originalFileName === 'string' && fold(current.originalFileName).includes(fold(name))) {
        return { id: current.id };
      }
    }
    cursor = page.nextCursor;
    if (cursor !== null && (typeof cursor !== 'string' || !cursor || seen.has(cursor))) throw invalid();
    if (cursor && seen.size >= 99) throw photoError(503, 'PHOTO_LOOKUP_INCOMPLETE', 'Photo search could not be completed');
    seen.add(cursor);
  } while (cursor);
  return null;
}

async function verifyOwnerPhoto(client, ownerId, id) {
  await checkOwner(client, ownerId);
  const current = await client.json('/assets/' + id);
  if (!owned(current, ownerId) || current.id.toLowerCase() !== id.toLowerCase()) {
    throw photoError(404, 'PHOTOS_NOT_FOUND', 'No such approved photo');
  }
}

module.exports = { conversationGrant, conversationSelection, lookupOwnerPhoto, verifyOwnerPhoto };
