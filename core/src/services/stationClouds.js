'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { sniff } = require('./imageArchive');

const MAX_BYTES = 16 * 1024 * 1024;
const FRESH_MS = 6 * 60 * 60 * 1000;
const ATTRIBUTION = 'Contains modified EUMETSAT data';

async function readFile(file, limit) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error('Invalid cloud file');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error('Cloud file changed during read');
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function loadImage(directory, sha256) {
  const bytes = await readFile(path.join(directory, sha256 + '.img'), MAX_BYTES);
  const mimeType = sniff(bytes);
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
    || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Invalid cloud image');
  const image = require('sharp')(bytes, { limitInputPixels: 4096 * 2048, failOn: 'warning' });
  const { width, height, pages } = await image.metadata();
  if (width !== 2 * height || pages > 1) throw new Error('Expected one global cloud map');
  // A header alone cannot establish that the texture is decodable.
  await image.raw().toBuffer();
  return { bytes, mimeType, width, height };
}

function createCloudReader({ directory = process.env.STATION_CLOUDS_DIR, now = Date.now } = {}) {
  let latest = null;
  let pending = null;

  async function refresh() {
    if (!directory || !path.isAbsolute(directory)) return null;
    // The producer publishes immutable bytes first and replaces the pointer atomically.
    const { acquiredAt, sha256 } = JSON.parse(await readFile(path.join(directory, 'current.json'), 1024));
    const acquired = Date.parse(acquiredAt);
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
      || typeof acquiredAt !== 'string' || !Number.isFinite(acquired) || acquired > now()
      || new Date(acquired).toISOString() !== acquiredAt.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')) {
      throw new Error('Invalid cloud acquisition');
    }
    if (latest && acquired <= latest.acquired) return latest;
    const image = await loadImage(directory, sha256);
    latest = { ...image, acquired };
    return latest;
  }

  return async function read() {
    // Share validation across image and metadata requests. A failed refresh
    // cannot replace or re-date a previously verified map.
    pending ??= refresh().catch(() => latest).finally(() => { pending = null; });
    const map = await pending;
    if (!map) return null;
    const { acquired, bytes, ...info } = map;
    const expires = acquired + FRESH_MS;
    return { bytes, meta: {
      ...info, acquiredAt: new Date(acquired).toISOString(), expiresAt: new Date(expires).toISOString(),
      stale: now() >= expires, attribution: ATTRIBUTION
    } };
  };
}

module.exports = { createCloudReader };
