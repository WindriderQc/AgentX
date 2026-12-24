'use strict';
const { randomBytes } = require('node:crypto');
const { frameKey } = require('./family-frame-access');
const TTL_MS = 120000;
const LIMIT = 256;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
function createFamilyFrameReceipts({ now = Date.now } = {}) {
  const issued = new Map();
  return {
    issue(device, sessionId, assetId, grantKey, lookup) {
      if (typeof grantKey !== 'string' || !/^[a-f0-9]{64}$/.test(grantKey)) return null;
      const binding = frameKey(device);
      if (!binding || typeof sessionId !== 'string' || !sessionId) return null;
      for (const [key, row] of issued) if (row.until <= now()) issued.delete(key);
      if (issued.size >= LIMIT) issued.delete(issued.keys().next().value);
      const token = randomBytes(32).toString('base64url');
      issued.set(token, { assetId, grantKey, sessionId, binding, lookup, until: now() + TTL_MS });
      return '/api/photos/frame/lookup/' + token + '/image';
    },
    claim(device, token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const row = issued.get(token);
      if (!row || row.binding !== frameKey(device)) return null;
      if (row.until <= now()) { issued.delete(token); return null; }
      return { assetId: row.assetId, sessionId: row.sessionId, grantKey: row.grantKey, ...(row.lookup && { lookup: row.lookup }) };
    }
  };
}
module.exports = { createFamilyFrameReceipts, familyFrameReceipts: createFamilyFrameReceipts() };
