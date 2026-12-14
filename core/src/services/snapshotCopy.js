'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// A remote receipt is insufficient to retire the previous recovery copy.
// Publish only after the stream, flush and advertised integrity checks succeed.
async function publishSnapshot(directory, snapshot, response, secure) {
  if (!response.body || typeof response.body.pipe !== 'function') {
    throw new Error('RAG snapshot response is not streamable');
  }
  const target = path.join(directory, snapshot.name);
  const temp = path.join(directory, '.snapshot-' + randomUUID() + '.partial');
  const digest = snapshot.checksum ? createHash('sha256') : null;
  let bytes = 0;
  const measure = new Transform({
    transform(chunk, encoding, next) {
      bytes += chunk.length;
      digest?.update(chunk);
      next(null, chunk);
    }
  });
  try {
    await pipeline(response.body, measure, fs.createWriteStream(temp, {
      flags: 'wx', mode: 0o600, flush: true
    }));
    const length = response.headers?.get?.('content-encoding')
      ? null : response.headers?.get?.('content-length');
    if (!bytes || [snapshot.size, length].some(size => size != null && Number(size) !== bytes)) {
      throw new Error('Qdrant snapshot length mismatch');
    }
    if (digest && digest.digest('hex') !== snapshot.checksum.toLowerCase()) {
      throw new Error('Qdrant snapshot checksum mismatch');
    }
    secure(temp, 0o600);
    fs.linkSync(temp, target); // Never replace an immutable name.
    return target;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { publishSnapshot };
