'use strict';

const sharp = require('sharp');
const { encode } = require('../../src/services/photos/conversationPreview');
const { MAX_IMAGE_BYTES } = require('../../src/services/photos/immichClient');

const source = { create: { width: 1800, height: 900, channels: 4, background: '#245fac' } };
const unavailable = { status: 502, code: 'PHOTO_PREVIEW_UNAVAILABLE' };

test.each(['jpeg', 'png', 'webp'])('returns only a bounded PNG from a %s preview', async format => {
  const bytes = await sharp(source).withMetadata({ orientation: 6 })
    .withExif({ IFD0: { Artist: 'Synthetic camera marker' } }).toFormat(format).toBuffer();
  const original = Buffer.from(bytes);
  const taken = await sharp(bytes).metadata();
  expect(taken.orientation).toBe(6);
  expect(taken.exif).toBeDefined();
  const preview = await encode({ bytes, contentType: 'image/' + format });
  const clean = await sharp(preview.bytes).metadata();
  expect(preview.contentType).toBe('image/png');
  expect(clean).toMatchObject({ format: 'png', width: 640, height: 1280 });
  for (const field of ['exif', 'icc', 'xmp', 'iptc', 'orientation']) expect(clean[field]).toBeUndefined();
  expect(preview.bytes.includes('Synthetic camera marker')).toBe(false);
  expect(bytes.equals(original)).toBe(true);
});

test('rejects unsupported, mislabeled, unreadable and oversized upstream images', async () => {
  const bytes = await sharp(source).png().toBuffer();
  for (const preview of [{ bytes, contentType: 'image/gif' }, { bytes, contentType: 'image/jpeg' },
    { bytes: bytes.subarray(0, 25), contentType: 'image/png' },
    { bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1), contentType: 'image/png' }]) {
    await expect(encode(preview)).rejects.toMatchObject(unavailable);
  }
});

test('a final encoding failure returns a generic error', async () => {
  const bytes = await sharp(source).png().toBuffer();
  const png = jest.spyOn(sharp.prototype, 'png').mockImplementationOnce(() => { throw Error('synthetic encoder detail'); });
  try {
    await expect(encode({ bytes, contentType: 'image/png' })).rejects.toMatchObject({
      ...unavailable, message: 'Family photo preview is unavailable'
    });
    expect(png).toHaveBeenCalledTimes(1);
  } finally {
    png.mockRestore();
  }
});
