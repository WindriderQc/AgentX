'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, realpath, rm, writeFile, link } = require('node:fs/promises');
const path = require('node:path');

const sha256 = data => createHash('sha256').update(data).digest('hex');

async function saveProfile(directory, bytes) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(await realpath(directory), 'subscription-' + sha256(bytes) + '.json');
  return savePrivate(file, bytes);
}

async function savePrivate(file, bytes) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    try { await link(temporary, file); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const meta = await lstat(file);
      if (!meta.isFile() || (meta.mode & 0o077) || !(await readFile(file)).equals(bytes)) throw new Error('SUBSCRIPTION_PROFILE_COLLISION');
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}

module.exports = { sha256, saveProfile, savePrivate };
