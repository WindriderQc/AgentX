'use strict';
const path = require('node:path').posix;
const { fetchData } = require('../dataServiceClient');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const { groupPatterns } = require('./photoFolderVisibility');
const { extensions, validRoot } = require('./photoMediaInventory');
const { fail } = require('./importFiles');

const SHA = /^[a-f0-9]{64}$/;
const images = new Set(extensions.split(','));
const { spotify } = require('./photoMediaPreview');
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value);

function indexedPath(root, value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\\]/.test(value) ||
      path.normalize(value) !== value || !value.startsWith(root + '/')) return '';
  const relative = value.slice(root.length + 1);
  return images.has(path.extname(relative).slice(1).toLowerCase()) ? relative : '';
}
function currentHash(file) {
  return SHA.test(file.sha256 || '') && typeof file.size === 'number' && typeof file.mtime === 'number' &&
    file.hash_fingerprint === file.size + ':' + file.mtime ? file.sha256 : '';
}
function createPhotoMediaBrowse({ config, cards, folders, read = fetchData, excluded = loadExcludedGalleryContent,
  previewLink = () => '' }) {
  return async function browse({ page = 1, search = '' } = {}) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000 ||
      typeof search !== 'string' || search.length > 120 || /[\x00-\x1f]/.test(search))
      throw fail('INVALID_MEDIA_QUERY', 'Invalid Media inventory page or search');
    const fixed = config(), root = fixed?.imageIndexRoot;
    if (!validRoot(root)) return { state: 'unconfigured' };
    const limit = 36;
    const query = new URLSearchParams({ root, extensions, page:String(page), limit:String(limit),
      search:search.trim(), includeDirname:'true', sortBy:'mtime', sortOrder:'desc' }).toString();
    try {
      const [data, groups] = await Promise.all([
        read('/api/v1/storage/files/browse', { query, timeoutMs:6000 }), folders.groups(fixed.libraryId),
      ]);
      const { files, pagination } = data?.body?.data || {};
      if (!data?.response?.ok || !Array.isArray(files) || files.length > limit ||
        !Number.isSafeInteger(pagination?.total) || pagination.total < 0) return { state:'unavailable' };
      const excludedSet = new Set(excluded()), groupRules = groupPatterns(groups);
      const valid = files.map(file => ({file, relative:indexedPath(root,file?.path)}))
        .filter(({file,relative}) => relative && !spotify.test(relative) && !excludedSet.has(file.sha256));
      // The NAS index owns file paths. A card can attest analysis only for
      // the current bytes, not just a remembered hash of an earlier revision.
      const ids = [...new Set(valid.map(({file}) => currentHash(file)).filter(Boolean))];
      const known = ids.length ? await cards.find({ _id:{ $in:ids }, libraryId:fixed.libraryId, 'metadata.type':'IMAGE' },
        { assetId:1, 'projection.relativePath':1, 'analysis.state':1, 'analysis.card.proposal.description':1 })
        .maxTimeMS(4000).lean() : [];
      const byHash = new Map(known.map(card => [card._id, card]));
      const results = [];
      for (const { file, relative } of valid) {
        const sha = currentHash(file), card = byHash.get(sha);
        if (groupRules.some(rule => rule.test(card?.projection?.relativePath || ''))) continue;
        const analyzed = card?.analysis?.state === 'completed' && typeof card.analysis.card?.proposal?.description === 'string';
        const thumbnail = analyzed && safeId(card.assetId) ? '/api/photos/assets/'+encodeURIComponent(card.assetId)+'/thumbnail' : '';
        const preview = previewLink(relative,root);
        results.push({ name:path.basename(relative), directory:path.dirname(relative),
          modified:typeof file.mtimeFormatted === 'string' ? file.mtimeFormatted : '',
          state:analyzed ? 'analyzed' : sha ? 'pending' : 'identity-unconfirmed', thumbnail, preview });
      }
      return { state:'indexed', page, limit, total:pagination.total, results };
    } catch { return { state:'unavailable' }; }
  };
}
module.exports = { createPhotoMediaBrowse, indexedPath, currentHash };
