'use strict';

const { sniff } = require('../imageArchive');
const { MAX_IMAGE_BYTES, photoError } = require('./immichClient');

const MAX_INPUT_PIXELS = 16 * 1024 * 1024;
const MAX_SIDE = 1280;
const supported = new Set(['image/jpeg', 'image/png', 'image/webp']);
const unavailable = () => photoError(502, 'PHOTO_PREVIEW_UNAVAILABLE', 'Family photo preview is unavailable');

async function encode({ bytes, contentType }) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_IMAGE_BYTES || !supported.has(contentType)
    || sniff(bytes) !== contentType) throw unavailable();
  try {
    const sharp = require('sharp');
    const { data, info } = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' })
      .autoOrient().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb').ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
    // Start a new encoder with only dimensions and RGBA pixels.
    const raw = { width: info.width, height: info.height, channels: 4 };
    return { contentType: 'image/png', bytes: await sharp(data, { raw }).png().toBuffer() };
  } catch {
    throw unavailable();
  }
}

module.exports = { encode };
