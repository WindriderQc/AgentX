'use strict';

const { hostUrlKey } = require('../../../shared/ollamaHostConfig');

// The shape every private endpoint inventory shares: rows of { id, endpoints },
// each endpoint an HTTP(S) origin. Returns the rows normalized and sorted, or
// throws on any invalid entry. The caller names its own setting in the error
// it raises and never echoes the value.
function endpointGroups(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 128 * 1024) throw new Error();
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length > 128) throw new Error();
  const ids = new Set();
  return rows.map(row => {
    if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(row.id)
      || ids.has(row.id) || Object.keys(row).some(key => !['id', 'endpoints'].includes(key))
      || !Array.isArray(row.endpoints)
      || !row.endpoints.length || row.endpoints.length > 128) throw new Error();
    ids.add(row.id);
    const endpoints = [...new Set(row.endpoints.map(value => {
      if (typeof value !== 'string' || value.length > 500) throw new Error();
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.search || url.hash || url.pathname !== '/') throw new Error();
      return hostUrlKey(value);
    }))].sort();
    return { id: row.id, endpoints };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

module.exports = { endpointGroups };
