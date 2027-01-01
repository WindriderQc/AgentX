'use strict';

// The host adapter provides a bounded observation. Core never opens a profile,
// obtains dashboard credentials or accepts a path from an HTTP request.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/;
const HASH = /^[a-f0-9]{64}$/;
const ORIGINS = ['product', 'instance', 'local', 'optional', 'former', 'bundled'];
const STATES = ['pending', 'approved', 'denied', 'expired', 'queued', 'applying', 'applied',
  'rolled-back', 'failed', 'uncertain', 'rejected', 'refused', 'blocked', 'aborted', 'reconcile', 'busy', 'claiming', 'stale', 'idle-timeout'];
function checked(ok, value) {
  if (!ok) throw new Error('Invalid skill inventory');
  return value;
}
function string(value, pattern = NAME) {
  return checked(typeof value === 'string' && pattern.test(value), value);
}
function relative(value) {
  return checked(typeof value === 'string' && value.length <= 380 &&
    value.split('/').every(s => NAME.test(s)), value);
}
function fingerprint(text) { return createHash('sha256').update(text).digest('hex'); }
function entry(row) {
  const item = {
    name: string(row.name), path: relative(row.path),
    source: checked(ORIGINS.includes(row.source), row.source),
    hash: string(row.hash, HASH), modified: typeof row.modified === 'boolean' ? row.modified : null,
    local: row.local === true, shadowed: row.shadowed === true, custom: row.custom === true
  };
  for (const field of ['packageHash', 'referenceHash', 'shadowHash']) {
    if (row[field]) item[field] = string(row[field], HASH);
  }
  return item;
}
function history(row) {
  return {
    id: string(row.id, /^[a-f0-9-]{36}$/), target: relative(row.target),
    digest: string(row.digest, HASH), before: string(row.before, HASH), after: string(row.after, HASH),
    verified: row.verified === true, released: row.released === true,
    state: checked(STATES.includes(row.state), row.state),
    time: checked(Number.isSafeInteger(row.time), row.time)
  };
}
function compare(release, current) {
  const { source, installed, observed, retained } = release;
  const names = new Set([source, installed, observed, current].flatMap(keys => Object.keys(keys)));
  const files = [...names].filter(k => k !== 'references/served.md').sort().map(k => {
    const [was, expected, actual, upstream] = [source, installed, observed, current].map(
      v => Object.hasOwn(v, k) ? string(v[k], HASH) : null
    );
    return { name: relative(k), expected, actual, upstream, custom: was !== expected,
      retained: retained.includes(k), changed: expected !== actual, update: was !== upstream };
  });
  return {
    revision: string(release.revision), homeRevision: string(release.homeRevision),
    digest: string(release.digest, HASH), files
  };
}
function project(data, bundle) {
  checked(data.schema === 1 && Array.isArray(data.profiles) && data.profiles.length <= 32);
  const current = Object.fromEntries(bundle.files.map(f => [f.name, fingerprint(f.text)]));
  const profiles = data.profiles.map(p => ({
    name: string(p.name), skills: p.skills.map(entry), history: p.history.slice(0, 100).map(history),
    release: p.release ? compare(p.release, current) : null
  }));
  return { observedAt: new Date(data.observedAt).toISOString(), profiles,
    revision: bundle.revision, entry: bundle.files.find(f => f.name === 'SKILL.md').text };
}
async function readInventory(root, bundle) {
  if (!root) return null;
  const file = path.join(root, 'config/operator-skill/inventory.json');
  let stat;
  try { stat = await fs.lstat(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  checked(stat.isFile() && stat.size <= 1024 * 1024);
  return project(JSON.parse(await fs.readFile(file, 'utf8')), bundle);
}
module.exports = { readInventory, project };
