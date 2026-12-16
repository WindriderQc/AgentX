'use strict';
const path = require('node:path').posix;
const { fetchData } = require('../dataServiceClient');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const { groupPatterns } = require('./photoFolderVisibility');
const { mediaResults } = require('./photoMediaResults');
const { extensions, validRoot, indexedPath, currentHash, spotify } = require('../../../../shared/photoMediaIndex');
const { fail } = require('./importFiles');
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value);
const limit = 36;

// The operator and the browser share exactly the same eligibility rules.
// Only this internal reader retains paths, content identities and claim state.
async function readMediaPage({ config, cards, folders, read = fetchData, excluded = loadExcludedGalleryContent },
  { page = 1, search = '' } = {}) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000 ||
    typeof search !== 'string' || search.length > 120 || /[\x00-\x1f]/.test(search))
    throw fail('INVALID_MEDIA_QUERY', 'Invalid Media inventory page or search');
  const fixed = config(), root = fixed?.imageIndexRoot;
  if (!validRoot(root) || !fixed.libraryId) return { state:'unconfigured' };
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
    const ids = [...new Set(valid.map(({file}) => currentHash(file)).filter(Boolean))];
    const known = ids.length ? await cards.find({ _id:{ $in:ids }, libraryId:fixed.libraryId, 'metadata.type':'IMAGE' },
      { assetId:1, 'projection.relativePath':1, 'analysis.state':1, 'analysis.card.proposal.description':1 })
      .maxTimeMS(4000).lean() : [];
    const byHash = new Map(known.map(card => [card._id, card]));
    const media = await mediaResults(fixed.libraryId, ids);
    const rows = [];
    for (const { file, relative } of valid) {
      const sha = currentHash(file), card = byHash.get(sha), result = media.get(sha);
      if (groupRules.some(rule => rule.test(card?.projection?.relativePath || ''))) continue;
      const imported = card?.analysis?.state === 'completed' && typeof card.analysis.card?.proposal?.description === 'string';
      const description = imported ? card.analysis.card.proposal.description
        : result?.state === 'completed' ? result.analysis?.proposal?.description : null;
      const analyzed = imported || (typeof description === 'string' && description.length > 0);
      rows.push({ file, relative, sha, card, result, imported, description, analyzed });
    }
    return { state:'indexed', page, limit, total:pagination.total, root, rows };
  } catch { return { state:'unavailable' }; }
}

function createPhotoMediaBrowse(deps) {
  const { previewLink = () => '' } = deps;
  return async function browse(input) {
    const data = await readMediaPage(deps, input);
    if (data.state !== 'indexed') return data;
    const { state, page, total, root } = data;
    const results = data.rows.map(({ file, relative, sha, card, imported, description, analyzed }) => ({
      name:path.basename(relative), directory:path.dirname(relative),
      modified:typeof file.mtimeFormatted === 'string' ? file.mtimeFormatted : '',
      state:analyzed ? 'analyzed' : sha ? 'pending' : 'identity-unconfirmed',
      thumbnail:imported && safeId(card.assetId) ? '/api/photos/assets/'+encodeURIComponent(card.assetId)+'/thumbnail' : '',
      preview:previewLink(relative, root),
      ...(analyzed && description ? { description:description.slice(0, 1200) } : {}),
    }));
    return { state, page, limit, total, results };
  };
}
module.exports = { createPhotoMediaBrowse, readMediaPage, indexedPath, currentHash };
