'use strict';
// One already verified byte stream per process. No source path,
// instance configuration, network call, persistent cache or model API.
const { MAX_BYTES, MAX_PIXELS, MAX_JPEG, validSize, jpegPreview } = require('./photoHeicPreview');
const sharp = require('sharp');
const heif = require('libheif-js/wasm-bundle');
sharp.cache(false);
sharp.concurrency(1);

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_BYTES) throw Error();
    chunks.push(chunk);
  }
  if (!size) throw Error();
  return Buffer.concat(chunks, size);
}

async function decode(bytes, width, height) {
  if (!validSize(width,height)) throw Error();
  const context = heif.heif_context_alloc();
  if (!context) throw Error();
  let handle, image;
  try {
    const result = heif.heif_context_read_from_memory(context,bytes);
    if (result.code !== heif.heif_error_code.heif_error_Ok) throw Error();
    const primary = heif.heif_js_context_get_primary_image_handle(context);
    if (!primary || primary.code) throw Error();
    handle = primary;
    if (heif.heif_image_handle_get_width(handle) !== width ||
        heif.heif_image_handle_get_height(handle) !== height) throw Error();
    // libheif applies the primary item's crop, mirror and rotation. Keep the
    // resulting orientation instead of rotating again from redundant EXIF.
    const decoded = await heif.heif_js_decode_image2(handle,
      heif.heif_colorspace.heif_colorspace_RGB, heif.heif_chroma.heif_chroma_interleaved_RGB);
    image = decoded?.image;
    const plane = decoded?.channels?.find(c => c.id === heif.heif_channel.heif_channel_interleaved);
    const row = width * 3;
    if (!image || !plane || plane.width !== width || plane.height !== height ||
        !Number.isSafeInteger(plane.stride) || plane.stride < row ||
        plane.data.length < (height-1)*plane.stride + row) throw Error();
    // Use the decoder's RGB memory directly until Sharp finishes. Compact
    // aligned scanlines in place rather than allocating a second pixel plane.
    const { data, stride } = plane;
    if (stride !== row) {
      for (let y=1; y<height; y++) data.copyWithin(y*row, y*stride, y*stride+row);
    }
    const rgb = Buffer.from(data.buffer, data.byteOffset, row*height);
    return await jpegPreview(sharp(rgb,{raw:{width,height,channels:3},limitInputPixels:MAX_PIXELS}));
  } finally {
    if (image) heif.heif_image_release(image);
    if (handle) heif.heif_image_handle_release(handle);
    heif.heif_context_free(context);
  }
}

(async () => {
  const jpeg = await decode(await readInput(), Number(process.argv[2]), Number(process.argv[3]));
  if (jpeg.length > MAX_JPEG) throw Error();
  process.stdout.write(jpeg);
})().catch(() => { process.exitCode = 1; });
