'use strict';
const { execFile } = require('node:child_process');
const path = require('node:path');

const MAX_BYTES = 24 * 1024 * 1024, MAX_PIXELS = 40000000, MAX_JPEG = 8 * 1024 * 1024;
const jpegPreview = image => image.resize({width:1200,height:900,fit:'inside',withoutEnlargement:true})
  .jpeg({quality:80}).toBuffer();
const validSize = (width, height) => Number.isSafeInteger(width) && width > 0
  && Number.isSafeInteger(height) && height > 0 && width * height <= MAX_PIXELS;
const failed = () => new Error('HEIC preview unavailable');

function run(bytes, width, height, execute, timeout) {
  // V8's heap limit does not include the decoder's WebAssembly memory.
  // 8192 pages cap that memory at 512 MiB. Linux also bounds total virtual
  // address space (including the V8 reservation) and CPU if the parent exits.
  const linux = process.platform === 'linux';
  const args = [
    ...(linux ? ['--core=0','--as=2684354560','--cpu=15','--',process.execPath] : []),
    '--disable-wasm-trap-handler','--max-old-space-size=64','--wasm-max-mem-pages=8192',
    path.join(__dirname, 'photoHeicWorker.cjs'), String(width), String(height),
  ];
  return new Promise((resolve,reject) => {
    const child = execute(linux ? '/usr/bin/prlimit' : process.execPath, args, {
      encoding:'buffer', maxBuffer:MAX_JPEG, timeout, killSignal:'SIGKILL', windowsHide:true,
      env:{ MALLOC_ARENA_MAX:'2', UV_THREADPOOL_SIZE:'1', VIPS_CONCURRENCY:'1' },
    }, (error, output) => {
      if (error || !Buffer.isBuffer(output) || output.length < 4 || output.length > MAX_JPEG ||
        output.readUInt16BE(0) !== 0xffd8 || output.readUInt16BE(output.length-2) !== 0xffd9) return reject(failed());
      resolve(output);
    });
    // A killed decoder can close stdin during the write. Settle only through
    // execFile's completion so the next decoder cannot race an exiting child.
    child.stdin?.on('error', () => {}).end(bytes);
  });
}

function createHeicDecoder({execute = execFile, timeout = 15000} = {}) {
  let pending = 0, tail = Promise.resolve();
  return async function decode(bytes, {format, compression, width, height}) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES || !validSize(width,height)
      || format !== 'heif' || compression !== 'hevc' || pending >= 2) throw failed();
    // Share one decoder slot across all Media readers in this process.
    pending++;
    const result = tail.then(() => run(bytes, width, height, execute, timeout));
    tail = result.then(() => {}, () => {});
    try { return await result; }
    finally { pending--; }
  };
}
module.exports = { MAX_BYTES, MAX_PIXELS, MAX_JPEG, validSize, jpegPreview, createHeicDecoder, decodeHeic:createHeicDecoder() };
