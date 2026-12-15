'use strict';
const fs = require('node:fs'), path = require('node:path');
const { fail } = require('./importFiles');

// Instance-only identities resolved from verified import receipts. This is a
// presentation rule, not deletion, reassignment, or an Immich index mutation.
function loadExcludedGalleryContent(env = process.env) {
  if (!env.AGENTX_INSTANCE_ROOT) return [];
  const file = path.join(env.AGENTX_INSTANCE_ROOT, 'config/photo-import/excluded-gallery-content.json');
  let value;
  try {
    if (fs.statSync(file).size > 2097152) throw fail('INVALID_GALLERY_EXCLUSIONS', 'Gallery exclusion list is too large');
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (value?.version !== 1 || !Array.isArray(value.sha256) ||
    value.sha256.some(x => typeof x !== 'string' || !/^[a-f0-9]{64}$/.test(x)))
    throw fail('INVALID_GALLERY_EXCLUSIONS', 'Expected verified content identities');
  return [...new Set(value.sha256)];
}
module.exports = { loadExcludedGalleryContent };
