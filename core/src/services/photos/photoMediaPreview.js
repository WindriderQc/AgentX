'use strict';
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const { groupPatterns } = require('./photoFolderVisibility');
const { MAX_BYTES, MAX_PIXELS, jpegPreview, decodeHeic } = require('./photoHeicPreview');
const { validRoot, spotify } = require('../../../../shared/photoMediaIndex');
const pictureExt = /\.(?:jpe?g|png|webp|gif|avif|heic|heif|tiff?)$/i;
const validRelative = value => typeof value === 'string' && value.length <= 2048 && !/[\x00-\x1f\\]/.test(value)
  && path.posix.normalize(value) === value && !value.startsWith('/') && !value.startsWith('../')
  && pictureExt.test(value) && !spotify.test(value);
const LIFE = 30 * 60 * 1000;

function createPhotoMediaPreview({ config, cards, folders, excluded = loadExcludedGalleryContent,
  settings = () => {
    const { mountBase, roots } = require('../../../surfaces/household/visuals').householdImageMount();
    return { mountBase, root:roots.photos };
  },
  digestKey = randomBytes(32), now = Date.now, resize = defaultResize } = {}) {
  let active = 0;
  function link(relative, root) {
    if (!validRoot(root) || !validRelative(relative) || settings().root !== root) return '';
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm',digestKey,nonce);
    const bytes = Buffer.concat([cipher.update(JSON.stringify([root,relative,now()+LIFE]),'utf8'),cipher.final()]);
    const token = Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url');
    return '/api/phone-media/processing/media-preview?token='+token;
  }
  async function read(token) {
    if (active >= 2 || typeof token !== 'string' || !/^[\w-]{40,14000}$/.test(token)) return null;
    try {
      const tokenBytes = Buffer.from(token,'base64url');
      const decipher = createDecipheriv('aes-256-gcm',digestKey,tokenBytes.subarray(0,12));
      decipher.setAuthTag(tokenBytes.subarray(12,28));
      const [root,relative,expiration] = JSON.parse(Buffer.concat([decipher.update(tokenBytes.subarray(28)),decipher.final()]).toString('utf8'));
      if (!Number.isSafeInteger(expiration) || expiration <= now()) return null;
      return localPreview(root, relative);
    } catch { return null; }
  }
  async function localPreview(root, relative, expected) {
    if (active >= 2) return null;
    let file;
    active++;
    try {
      const fixed = config(), options = settings();
      if (!validRoot(root) || !validRelative(relative) ||
          !fixed?.libraryId || fixed.imageIndexRoot !== root || options.root !== root) return null;
      const mount = await fs.promises.realpath(path.join(options.mountBase,'photos'));
      const target = await fs.promises.realpath(path.join(mount,relative));
      if (mount === path.sep || !target.startsWith(mount + path.sep)) return null;
      file = await fs.promises.open(target,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      // Validate the opened identity, not just a path which could change after
      // the realpath check. Core's production runtime is Linux.
      if (!(await fs.promises.realpath('/proc/self/fd/'+file.fd)).startsWith(mount + path.sep)) return null;
      const before = await file.stat();
      if (!before.isFile() || before.size < 1 || before.size > MAX_BYTES) return null;
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const {bytesRead} = await file.read(buffer,length,buffer.length-length,length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await file.stat();
      if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
      const bytes = buffer.subarray(0,length), sha = createHash('sha256').update(bytes).digest('hex');
      if (expected && (sha !== expected.sha256 || fixed.libraryId !== expected.libraryId)) return null;
      if (excluded().includes(sha)) return null;
      const groups = await folders.groups(fixed.libraryId);
      if (groups.length) {
        const card = await cards.findOne({_id:sha,libraryId:fixed.libraryId},{'projection.relativePath':1}).maxTimeMS(4000).lean();
        if (groupPatterns(groups).some(rule=>rule.test(card?.projection?.relativePath || ''))) return null;
      }
      return await resize(bytes);
    } catch { return null; }
    finally { try { await file?.close(); } catch {} active--; }
  }
  return { link, read,
    verified:({ relative, root, sha256, libraryId }) => localPreview(root, relative, {sha256, libraryId}) };
}

async function defaultResize(bytes) {
  const sharp = require('sharp');
  try {
    return await jpegPreview(sharp(bytes, { limitInputPixels:MAX_PIXELS }).rotate());
  } catch (error) {
    // Some Sharp builds can inspect HEVC in a HEIF container but lack its
    // pixel decoder. Never use another decoder to bypass a metadata limit.
    if (bytes.toString('latin1',4,8) !== 'ftyp') throw error;
    const metadata = await sharp(bytes, { limitInputPixels:MAX_PIXELS }).metadata();
    return decodeHeic(bytes, metadata);
  }
}

module.exports = { createPhotoMediaPreview, spotify, validRelative, MAX_BYTES };
