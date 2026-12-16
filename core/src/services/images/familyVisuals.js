'use strict';

const { randomUUID } = require('node:crypto');
const FamilyRevision = require('../../../models/FamilyVisualRevision');
const PrivateRevision = require('../../../models/ImageVisualRevision');
const library = require('./visualLibrary');
const { MAX_BYTES, MAX_PIXELS, hash, error, invalid, missing, conflict, keys, uuid, label, integer } = require('./visualValidation');

const USES = ['sticker', 'background'];
let indexes;
const ready = () => indexes ||= FamilyRevision.createIndexes().catch(err => { indexes = null; throw err; });
const latest = query => FamilyRevision.findOne(query).sort({ version: -1 });
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function familyFields({ shareId: id, version, name, aliases, uses, width, height }) {
  return { id, version, name, aliases, uses, width, height };
}

function workshopFields(row) {
  return row ? { ...familyFields(row), sourceVersion: row.sourceVersion, active: row.active } : null;
}

function publicLabel(value) {
  const text = label(value, 64);
  if (!normalize(text) || /[<>/\\\p{Cf}]/u.test(text)) throw invalid('Choose a short name without markup or paths.');
  return text;
}

function publication({ name, aliases = [], uses, sourceVersion }) {
  if (!Array.isArray(uses) || !uses.length || uses.length > USES.length || uses.some(use => !USES.includes(use))
      || new Set(uses).size !== uses.length) throw invalid('Choose a sticker, a background or both.');
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1) throw invalid('Choose a Workshop version.');
  if (!Array.isArray(aliases) || aliases.length > 8) throw invalid('Use at most eight Family aliases.');
  return { sourceVersion, name: publicLabel(name), aliases: aliases.map(publicLabel), uses };
}

async function source(visualId, sourceVersion) {
  const row = await PrivateRevision.findOne({ visualId }).sort({ version: -1 }).select('version archived width height').lean();
  if (!row) throw missing();
  if (sourceVersion !== undefined && (row.version !== sourceVersion || row.archived)) throw conflict();
  return row;
}

async function status(id) {
  const visualId = uuid(id);
  await ready();
  await source(visualId);
  return workshopFields(await latest({ visualId }).lean());
}

// Preview and publish use the same deterministic transformation. Never expose
// the private file, even if it is already a PNG. A raw pixel round trip drops
// embedded metadata and lets us erase invisible RGB behind zero alpha.
async function sanitized(visualId, sourceVersion) {
  const { width, height } = await source(visualId, sourceVersion);
  const { bytes } = await library.image(visualId, String(sourceVersion));
  const sharp = require('sharp');
  const { data, info } = await sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' })
    .rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== width || info.height !== height || info.channels !== 4) throw conflict();
  for (let i = 3; i < data.length; i += 4) {
    if (!data[i]) data[i - 3] = data[i - 2] = data[i - 1] = 0;
  }
  const image = await sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
  if (image.length > MAX_BYTES) throw error(413, 'VISUAL_TOO_LARGE', 'The Family PNG exceeds 8 MiB. Choose a smaller source.');
  return { image, width, height };
}

async function preview(id, version) {
  const visualId = uuid(id);
  const sourceVersion = integer(version, 1, Number.MAX_SAFE_INTEGER);
  const { image } = await sanitized(visualId, sourceVersion);
  await source(visualId, sourceVersion);
  return image;
}

async function makeCopy(visualId, version) {
  const copy = await sanitized(visualId, version);
  const thumbnail = await require('sharp')(copy.image, { limitInputPixels: MAX_PIXELS })
    .resize(256, 256, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  // The Workshop could have replaced or archived the source while we decoded.
  await source(visualId, version);
  return { ...copy, imageHash: hash(copy.image), thumbnail, thumbnailHash: hash(thumbnail) };
}

async function save(id, body) {
  const visualId = uuid(id);
  const withdraw = body?.withdraw === true;
  keys(body, ['requestId', 'expectedVersion', ...(withdraw ? ['withdraw'] : ['sourceVersion', 'name', 'aliases', 'uses'])]);
  const requestId = uuid(body.requestId);
  const expected = body.expectedVersion;
  if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER) {
    throw invalid('Specify the Family version being edited.');
  }
  const details = withdraw ? null : publication(body);
  const requestHash = hash(JSON.stringify([visualId, expected, details]));
  async function receipt() {
    const row = await FamilyRevision.findById(requestId).lean();
    if (row && row.requestHash !== requestHash) {
      throw error(409, 'VISUAL_REQUEST_CONFLICT', 'This request was used for a different change.');
    }
    return workshopFields(row);
  }
  await ready();
  const prior = await receipt();
  if (prior) return prior;
  const current = await latest({ visualId }).lean();
  if ((current?.version ?? 0) !== expected || (withdraw && !current?.active)) {
    const accepted = await receipt();
    if (accepted) return accepted;
    throw conflict();
  }
  try {
    // Withdrawal requires no private file access, even if it was archived.
    const content = withdraw ? {
      sourceVersion: current.sourceVersion, name: current.name, aliases: current.aliases,
      uses: current.uses, width: current.width, height: current.height
    } : { ...details, ...await makeCopy(visualId, details.sourceVersion) };
    const row = await FamilyRevision.create({
      _id: requestId, requestHash, visualId, shareId: current?.shareId || randomUUID(),
      version: expected + 1, active: !withdraw, ...content
    });
    return workshopFields(row);
  } catch (err) {
    // An identical concurrent request may have committed during conversion.
    const accepted = await receipt();
    if (accepted) return accepted;
    if (err.code === 11000) throw conflict();
    throw err;
  }
}

async function readCopy(query, version, use, thumbnail) {
  const expected = integer(version, 1, Number.MAX_SAFE_INTEGER);
  await ready();
  const key = thumbnail ? 'thumbnail' : 'image';
  // The version, role and visibility checks must follow the latest lookup.
  // Putting them in the query could authorize a superseded or withdrawn copy.
  const row = await latest(query).select('active version uses ' + key + ' ' + key + 'Hash').lean();
  if (!row?.active || row.version !== expected || (use && !row.uses.includes(use))) throw missing();
  const bytes = Buffer.isBuffer(row[key]) ? row[key] : row[key]?.buffer;
  if (!Buffer.isBuffer(bytes) || hash(bytes) !== row[key + 'Hash']) {
    throw error(503, 'VISUAL_UNAVAILABLE', 'The Family image could not be verified.');
  }
  return bytes;
}

async function current(id, version) {
  return readCopy({ visualId: uuid(id) }, version, null, false);
}

async function image(id, version, use, thumbnail = false) {
  if (!USES.includes(use)) throw missing();
  return readCopy({ shareId: uuid(id) }, version, use, thumbnail);
}

async function search(use, phrase, exact) {
  if (!USES.includes(use)) throw invalid('Choose a sticker or background.');
  const query = label(phrase, 160, true);
  const term = normalize(query);
  if (!term && (query || exact)) return [];
  await ready();
  const rows = await FamilyRevision.aggregate([
    { $sort: { shareId: 1, version: -1 } },
    { $project: { _id: 0, shareId: 1, active: 1, version: 1, name: 1, aliases: 1, uses: 1, width: 1, height: 1 } },
    { $group: { _id: '$shareId', latest: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$latest' } },
    { $match: { active: true, uses: use } },
    { $sort: { name: 1, shareId: 1 } }
  ]);
  // Preserve homonyms for explicit selection. No implicit default by recency.
  return rows.filter(row => !term || [row.name, ...row.aliases].some(text =>
    exact ? normalize(text) === term : normalize(text).includes(term))).map(familyFields);
}

const list = (use, q = '') => search(use, q, false);
const resolve = (use, phrase) => search(use, phrase, true);
module.exports = { status, save, preview, current, list, resolve, image };
