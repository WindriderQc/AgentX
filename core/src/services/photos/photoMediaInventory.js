'use strict';
const path = require('node:path').posix;
const { fetchData } = require('../dataServiceClient');
const extensions = 'jpg,jpeg,png,heic,heif,webp,gif,tif,tiff,avif,bmp,dng,cr2,nef,arw';

function validRoot(root) {
  return typeof root === 'string' && root !== '/' && path.isAbsolute(root) &&
    root === path.normalize(root) && !root.endsWith('/') && !/[\x00-\x1f\\]/.test(root);
}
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
