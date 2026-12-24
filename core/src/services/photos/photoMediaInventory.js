'use strict';
const { mediaResults } = require('./photoMediaResults');
const { fetchData } = require('../dataServiceClient');
const { SHA, MAX_FILES, validRoot, extensions } = require('../../../../shared/photoMediaIndex');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const { groupPatterns } = require('./photoFolderVisibility');

// A previous Data release can supply the raw inventory, but no analysis count.
async function readPhotoMediaInventory(root, read = fetchData) {
  if (!validRoot(root)) return {state:'unconfigured'};
  try {
    const query = new URLSearchParams({root, extensions, limit:'1'}).toString();
    const {response,body} = await read('/api/v1/storage/files/browse',{query,timeoutMs:6000});
    const total = body?.data?.pagination?.total;
    return response?.ok && Number.isSafeInteger(total) && total >= 0 ? {state:'indexed',total} : {state:'unavailable'};
  } catch { return {state:'unavailable'}; }
}

const count = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_FILES;
function inventoryGroups(data, excluded) {
  const { total, skipped, unidentified, identities } = data;
  if (![total, skipped, unidentified].every(count) || !Array.isArray(identities) || identities.length > total)
    throw Error('Invalid image inventory');
  const seen = new Set(), copies = new Map();
  let accounted = skipped + unidentified, hidden = skipped, unconfirmed = unidentified;
  for (const row of identities) {
    if (!Array.isArray(row) || row.length !== 3) throw Error('Invalid image group');
    const [sha, current, stale] = row;
    if (typeof sha !== 'string' || !SHA.test(sha) || seen.has(sha) ||
        !count(current) || !count(stale) || current + stale === 0) throw Error('Invalid image counts');
    seen.add(sha);
    accounted += current + stale;
    // As in Media browse, an excluded remembered hash stays hidden even if stale.
    if (excluded.has(sha)) { hidden += current + stale; continue; }
    unconfirmed += stale;
    if (current) copies.set(sha, current);
  }
  if (accounted !== total) throw Error('Incomplete image inventory');
  return { copies, hidden, unconfirmed };
}

async function coverage(data, { cards, folders, libraryId, excluded }) {
  const groups = inventoryGroups(data, new Set(excluded()));
  const rules = groupPatterns(await folders.groups(libraryId));
  const ids = [...groups.copies.keys()];
  const analyzed = new Set();
  const deadline = Date.now() + 5000;
  // Project only the proof of analysis and the source group, never the proposal.
  for (let start = 0; start < ids.length; start += 2000) {
    const maxTimeMS = deadline - Date.now();
    if (maxTimeMS <= 0) throw Error('Image coverage timed out');
    const rows = await cards.aggregate([
      { $match: { libraryId, 'metadata.type':'IMAGE', _id:{ $in:ids.slice(start, start + 2000) } } },
      { $project: { source:'$projection.relativePath', analyzed: { $and: [
        { $eq:['$analysis.state','completed'] },
        { $eq:[{ $type:'$analysis.card.proposal.description' },'string'] },
      ] } } },
    ]).option({ maxTimeMS });
    for (const row of rows) {
      if (rules.some(rule => rule.test(row.source || ''))) {
        groups.hidden += groups.copies.get(row._id);
        groups.copies.delete(row._id);
      } else if (row.analyzed) analyzed.add(row._id);
    }
    const missing = ids.slice(start, start + 2000).filter(id => groups.copies.has(id) && !analyzed.has(id));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('Image coverage timed out');
    const media = await mediaResults(libraryId, missing, { proofOnly:true, maxTimeMS:remaining });
    for (const id of media.keys()) analyzed.add(id);
  }
  const distinct = groups.copies.size;
  return { distinct, analyzed:analyzed.size, pending:distinct - analyzed.size, unconfirmed:groups.unconfirmed,
    duplicates:data.total - groups.hidden - groups.unconfirmed - distinct, excluded:groups.hidden };
}

function createPhotoMediaInventory({ config, cards, folders, read = fetchData, excluded = loadExcludedGalleryContent }) {
  const pending = new Map();
  function inventory(root) {
    if (!pending.has(root)) {
      const query = new URLSearchParams({ root }).toString();
      const request = read('/api/v1/storage/files/image-identities', { query, timeoutMs:8000, acceptNotFound:true });
      pending.set(root, request.finally(() => pending.delete(root)));
    }
    return pending.get(root);
  }
  return async function mediaInventory() {
    const fixed = config(), root = fixed?.imageIndexRoot;
    if (!validRoot(root) || !fixed.libraryId) return {state:'unconfigured'};
    let indexed;
    try {
      const { response, body } = await inventory(root);
      if ([404, 422].includes(response?.status)) return readPhotoMediaInventory(root, read);
      if (!response?.ok || body?.status !== 'success' || !count(body?.data?.total)) return {state:'unavailable'};
      indexed = { state:'indexed', total:body.data.total };
      const result = await coverage(body.data, { cards, folders, libraryId:fixed.libraryId, excluded });
      return { ...indexed, coverage:result };
    } catch {
      return indexed || { state:'unavailable' };
    }
  };
}
module.exports = { readPhotoMediaInventory, createPhotoMediaInventory, validRoot, extensions };
