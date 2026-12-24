'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const sharp = require('sharp');
const { createPhotoMediaPreview } = require('../../src/services/photos/photoMediaPreview');
const { createHeicDecoder, MAX_BYTES, MAX_JPEG } = require('../../src/services/photos/photoHeicPreview');

// Synthetic 96 by 48 red and blue bars encoded locally with heif-enc (x265).
// The second container adds a 90-degree counterclockwise irot to its primary
// grid. Both fixtures contain actual HEVC bitstreams and no private metadata.
const landscape = Buffer.from(
  'AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABrW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAA' +
  'DnBpdG0AAAAAAAIAAAAQaWRhdAAAAAAAYAAwAAAAOGlsb2MBAAAAREAAAgABAAAAAAAAAc0AAQAAAAAAAADUAAIAAQAAAAAA' +
  'AAABAAAAAAAAAAgAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAQABAABodmMxAAAAABVpbmZlAgAAAAACAABncmlkAAAAANhp' +
  'cHJwAAAAtmlwY28AAAB2aHZjQwEDcAAAAAAAAAAAAB7wAPz9+PgAAA8DIAABABhAAQwB//8DcAAAAwCQAAADAAADAB66AkAh' +
  'AAEAKkIBAQNwAAADAJAAAAMAAAMAHqAwgQWW6uSmubgQEDAgAAADACAAAAMAISIAAQAGRAHBc8CJAAAAFGlzcGUAAAAAAAAA' +
  'YAAAAEAAAAAUaXNwZQAAAAAAAABgAAAAMAAAABBwaXhpAAAAAAMICAgAAAAaaXBtYQAAAAAAAAACAAECgQIAAgIDhAAAABpp' +
  'cmVmAAAAAAAAAA5kaW1nAAIAAQABAAAA3G1kYXQAAADQKAGvCuA7crC///s+At7/gbx//7uqaaNlI7RPfDI//qQ2b/y3hbVd' +
  '5rwTOsahkElUvSRvhjbaHwxl6PJsioLQBUkLZVkAzySKuP/+X0vlU0z1vQdnJz8BlxGRVvXxvVOtgvj4BsoG+CuZjF9VXEtd' +
  '4FDxOJ5N88gF6oBmAAVvAEKRvZG7/90vU+VNMW/opIui/V9Jf2H6L+emAxOXfbB4jy+lrB/ICdtUyGPrLhJ3A2uACAjn/pTk' +
  'pZS+6XqcKm+e/dbRbftZ5am3DKu2n183wA==', 'base64');
const portrait = Buffer.from(
  'AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABt21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAA' +
  'DnBpdG0AAAAAAAIAAAAQaWRhdAAAAAAAYAAwAAAAOGlsb2MBAAAAREAAAgABAAAAAAAAAdcAAQAAAAAAAADUAAIAAQAAAAAA' +
  'AAABAAAAAAAAAAgAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAQABAABodmMxAAAAABVpbmZlAgAAAAACAABncmlkAAAAAOJp' +
  'cHJwAAAAv2lwY28AAAB2aHZjQwEDcAAAAAAAAAAAAB7wAPz9+PgAAA8DIAABABhAAQwB//8DcAAAAwCQAAADAAADAB66AkAh' +
  'AAEAKkIBAQNwAAADAJAAAAMAAAMAHqAwgQWW6uSmubgQEDAgAAADACAAAAMAISIAAQAGRAHBc8CJAAAAFGlzcGUAAAAAAAAA' +
  'YAAAAEAAAAAUaXNwZQAAAAAAAABgAAAAMAAAABBwaXhpAAAAAAMICAgAAAAJaXJvdAEAAAAbaXBtYQAAAAAAAAACAAECgQIA' +
  'AgMDhIUAAAAaaXJlZgAAAAAAAAAOZGltZwACAAEAAQAAANxtZGF0AAAA0CgBrwrgO3Kwv//7PgLe/4G8f/+7qmmjZSO0T3wy' +
  'P/6kNm/8t4W1Xea8EzrGoZBJVL0kb4Y22h8MZejybIqC0AVJC2VZAM8kirj//l9L5VNM9b0HZyc/AZcRkVb18b1TrYL4+AbK' +
  'BvgrmYxfVVxLXeBQ8TieTfPIBeqAZgAFbwBCkb2Ru//dL1PlTTFv6KSLov1fSX9h+i/npgMTl32weI8vpawfyAnbVMhj6y4S' +
  'dwNrgAgI5/6U5KWUvul6nCpvnv3W0W37WeWptwyrtp9fN8A=', 'base64');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const meta = {format:'heif',compression:'hevc',width:96,height:48};

test.each([
  ['bars.heic',landscape,96,48,2,0],
  ['rotated.heif',portrait,48,96,0,2],
])('browser and verified analysis read the same oriented JPEG for %s',async (name,bytes,width,height,first,last) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(),'heic-media-'));
  try {
    const root = '/fixture/media', libraryId = 'fixture';
    const file = path.join(dir,'photos',name);
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file,bytes);
    const preview = createPhotoMediaPreview({config:()=>({imageIndexRoot:root,libraryId}),excluded:()=>[],
      settings:()=>({root,mountBase:dir}),folders:{groups:async()=>[]}});
    expect(await sharp(bytes).metadata()).toMatchObject({format:'heif',compression:'hevc',width,height});
    const token = new URL(preview.link(name,root),'http://localhost').searchParams.get('token');
    const args = {relative:name,root,libraryId,sha256:sha(bytes)};
    expect(await preview.verified({...args,sha256:'f'.repeat(64)})).toBeNull();
    const [thumbnail,verified] = await Promise.all([preview.read(token),preview.verified(args)]);
    expect(Buffer.isBuffer(thumbnail)).toBe(true);
    expect(verified.equals(thumbnail)).toBe(true);
    const info = await sharp(verified).metadata();
    expect(info).toMatchObject({format:'jpeg',width,height});
    expect(info.exif).toBeUndefined();
    const pixels = await sharp(verified).removeAlpha().raw().toBuffer();
    expect(pixels[first]).toBeGreaterThan(210);
    expect(pixels[pixels.length-3+last]).toBeGreaterThan(210);
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(await fs.readdir(path.dirname(file))).toEqual([name]);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('the fallback accepts only bounded HEVC originals and real dimensions before spawning',async () => {
  const execute = jest.fn(), decode = createHeicDecoder({execute});
  for (const overrides of [{format:'jpeg'}, {compression:'av1'}, {width:0}, {height:2.5},
    {width:10000,height:4001}, {width:Infinity}]) {
    await expect(decode(landscape,{...meta,...overrides})).rejects.toThrow('unavailable');
  }
  await expect(decode(Buffer.alloc(MAX_BYTES+1),meta)).rejects.toThrow('unavailable');
  expect(execute).not.toHaveBeenCalled();
});

test('a malformed stream or changed primary dimensions fail closed and release the decoder slot',async () => {
  const decode = createHeicDecoder();
  await expect(decode(landscape.subarray(0,120),meta)).rejects.toThrow('unavailable');
  await expect(decode(landscape,{...meta,height:49})).rejects.toThrow('unavailable');
  const image = await decode(landscape,meta);
  expect(await sharp(image).metadata()).toMatchObject({format:'jpeg',width:96,height:48});
});

test('one child at a time, one queued reader, and no original in argv or inherited configuration',async () => {
  const pending = [];
  const execute = jest.fn((binary,args,opts,done) => { pending.push(done); return {}; });
  const decode = createHeicDecoder({execute});
  const one = decode(landscape,meta), two = decode(landscape,meta);
  await expect(decode(landscape,meta)).rejects.toThrow('unavailable');
  expect(execute).toHaveBeenCalledTimes(1);
  const [,args,opts] = execute.mock.calls[0];
  expect(args).toEqual(expect.arrayContaining(['--wasm-max-mem-pages=8192','--max-old-space-size=64']));
  expect(opts).toMatchObject({timeout:15000,killSignal:'SIGKILL',maxBuffer:MAX_JPEG});
  expect(opts.env.MONGODB_URI).toBeUndefined();
  expect(args).not.toContain(landscape.toString('base64'));
  pending.shift()(Error('child exited'));
  await expect(one).rejects.toThrow('unavailable');
  expect(execute).toHaveBeenCalledTimes(2);
  pending.shift()(null,Buffer.from('invalid response'));
  await expect(two).rejects.toThrow('unavailable');
});

test('a timed-out HEVC child is killed and reaped before the caller returns',async () => {
  let child;
  const decode = createHeicDecoder({timeout:1,execute:(...args) => (child=execFile(...args))});
  await expect(decode(landscape,meta)).rejects.toThrow('unavailable');
  expect(child.killed).toBe(true);
  expect(child.signalCode).toBe('SIGKILL');
});
