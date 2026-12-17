'use strict';

const { open, readFile, rename, unlink } = require('node:fs/promises');

// Periodic model refreshes and subscription metadata updates can race. Prepare
// and validate outside the lock, then reject a stale read before the rename.
async function publishCatalog(output, staged, expected) {
  const lock = `${output}.publishing`;
  const handle = await open(lock, 'wx', 0o600);
  try {
    if (expected && !(await readFile(output)).equals(expected)) throw new Error('CATALOG_CHANGED');
    await rename(staged, output);
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

module.exports = { publishCatalog };
