'use strict';
// One definition of eligible indexed images and current content for Data and Core.
const path = require('node:path').posix;
const MAX_FILES = 100000;
const extensions = 'jpg,jpeg,png,heic,heif,webp,gif,tif,tiff,avif,bmp,dng,cr2,nef,arw';

function validRoot(root) {
  return typeof root === 'string' && root !== '/' && root.length <= 2048 && root.trim() === root && path.isAbsolute(root) &&
    root === path.normalize(root) && !root.endsWith('/') && !/[\x00-\x1f\\]/.test(root);
}
const SHA = /^[a-f0-9]{64}$/;
const images = new Set(extensions.split(','));
const spotify = /(?:^|\/)(?:spotifycache|com\.spotify\.music)(?:\/|$)/i;
function indexedPath(root, value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\\]/.test(value) ||
      path.normalize(value) !== value || !value.startsWith(root + '/')) return '';
  const relative = value.slice(root.length + 1);
  return images.has(path.extname(relative).slice(1).toLowerCase()) ? relative : '';
}
function currentHash(file) {
  return typeof file.sha256 === 'string' && SHA.test(file.sha256) && Number.isFinite(file.size) && Number.isFinite(file.mtime) &&
    file.hash_fingerprint === file.size + ':' + file.mtime ? file.sha256 : '';
}

module.exports = { SHA, MAX_FILES, validRoot, extensions, indexedPath, spotify, currentHash };
