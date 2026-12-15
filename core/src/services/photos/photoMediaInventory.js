'use strict';
const { fetchData } = require('../dataServiceClient');
const { validRoot, extensions } = require('../../../../shared/photoMediaIndex');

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

module.exports = { readPhotoMediaInventory, validRoot, extensions };
