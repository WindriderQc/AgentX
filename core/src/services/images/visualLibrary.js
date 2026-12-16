'use strict';

const { createHash, randomUUID } = require('node:crypto');
const Revision = require('../../../models/ImageVisualRevision');
const { sniff } = require('../imageArchive');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const CATEGORIES = ['logo', 'photo', 'character', 'background', 'other'];
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_EDGE = 8192;
const hash = value => createHash('sha256').update(value).digest('hex');
const fold = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const error = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const invalid = message => error(400, 'VISUAL_INVALID', message);
const missing = () => error(404, 'VISUAL_NOT_FOUND', 'This visual or version is unavailable.');
const conflict = () => error(409, 'VISUAL_CONFLICT', 'The visual has changed. Refresh the library and check this version.');
function duplicate(current, sha256) {
  const message = current.sha256 === sha256 ? 'This original is already in the library.'
    : 'This original is already stored in an earlier revision.';
  return Object.assign(error(409, 'VISUAL_DUPLICATE', message), { existing: fields(current) });
}
let indexes;
const ready = () => indexes ||= Revision.createIndexes().catch(err => { indexes = null; throw err; });

function keys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !allowed.includes(k))) throw invalid('Unknown visual fields.');
}

function uuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid('A valid visual or request identifier is required.');
  return value.toLowerCase();
}

function label(value, max, allowEmpty = false) {
  const normalized = typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Cs}]/u.test(value)
    ? value.trim().normalize('NFC') : null;
  if (normalized === null || normalized.length > max || (!allowEmpty && !normalized)) {
    throw invalid('Check the length and spelling of the visual name, aliases or search.');
  }
  return normalized;
}

function details({ name, aliases = [], category }) {
  if (!CATEGORIES.includes(category)) throw invalid('Choose a visual category.');
  if (!Array.isArray(aliases) || aliases.length > 8) throw invalid('Use at most eight aliases.');
  return { name: label(name, 100), aliases: aliases.map(value => label(value, 64)), category };
}

function fields({ visualId: id, version, name, aliases, category, archived, sha256, width, height, mime }) {
  return { id, version, name, aliases, category, archived, sha256, width, height, mime };
}

function integer(value, min, max) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(value) ||
      Number(value) < min || Number(value) > max) throw invalid('Invalid page or version number.');
  return Number(value);
}

async function list(query) {
  keys(query, ['archived', 'q', 'limit', 'offset']);
  const archived = integer(query.archived ?? '0', 0, 1) === 1;
  const offset = integer(query.offset ?? '0', 0, Number.MAX_SAFE_INTEGER);
  const limit = integer(query.limit ?? '12', 1, 24);
  const search = fold(label(query.q ?? '', 100, true));
  await ready();
  // Search only the latest state. Matching first would revive renamed or
  // archived visuals. Never bring image buffers into a sort or list response.
  const [page] = await Revision.aggregate([
    { $sort: { visualId: 1, version: -1 } },
    { $project: { original: 0, thumbnail: 0, thumbnailHash: 0, requestHash: 0 } },
    { $group: { _id: '$visualId', latest: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$latest' } },
    { $match: { archived, ...(search && { $expr: {
      $gte: [{ $indexOfCP: ['$searchText', { $literal: search }] }, 0]
    } }) } },
    { $facet: {
      items: [{ $sort: { createdAt: -1, visualId: 1 } }, { $skip: offset }, { $limit: limit }],
      total: [{ $count: 'count' }]
    } }
  ]);
  return { items: page.items.map(fields), total: page.total[0]?.count || 0 };
}

function file(dataUrl) {
  if (typeof dataUrl !== 'string') throw invalid('Choose an original PNG or JPEG file.');
  if (dataUrl.length > 4 * Math.ceil(MAX_BYTES / 3) + 23) throw error(413, 'VISUAL_TOO_LARGE', 'Visuals must be 8 MiB or less.');
  const prefix = /^data:(image\/(?:jpeg|png));base64,/.exec(dataUrl);
  if (!prefix) throw invalid('Choose an original PNG or JPEG file.');
  const body = dataUrl.slice(prefix[0].length);
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length > MAX_BYTES) throw error(413, 'VISUAL_TOO_LARGE', 'Visuals must be 8 MiB or less.');
  if (bytes.toString('base64') !== body || sniff(bytes) !== prefix[1]) throw invalid('The image data or type is invalid.');
  return { original: bytes, sha256: hash(bytes), mime: prefix[1] };
}

// libpng can decode only the first frame of an animated PNG. The browser
// would see an animation, so check the chunk table independently.
function staticPng(bytes) {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const tag = bytes.toString('latin1', offset + 4, offset + 8);
    if (['acTL', 'fcTL', 'fdAT'].includes(tag)) return false;
    offset += 12 + bytes.readUInt32BE(offset);
    if (tag === 'IEND') return offset === bytes.length;
  }
  return false;
}

async function verify(upload) {
  const { original, mime } = upload;
  if (mime === 'image/png' && !staticPng(original)) throw invalid('Use a complete, static PNG image.');
  const sharp = require('sharp');
  const image = sharp(original, { limitInputPixels: MAX_PIXELS, failOn: 'warning' });
  try {
    const info = await image.metadata();
    if ('image/' + info.format !== mime || info.pages > 1 ||
        Math.max(info.width, info.height) > MAX_EDGE || info.width * info.height > MAX_PIXELS) throw invalid('Check dimensions.');
    const { width, height } = info.autoOrient;
    const thumbnail = await image.rotate().resize(256, 256, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    return { ...upload, width, height, thumbnail, thumbnailHash: hash(thumbnail) };
  } catch {
    throw invalid('Choose a valid static PNG or JPEG up to 16 megapixels, 8192 pixels per side.');
  }
}

function receipt(row, requestHash) {
  if (row.requestHash !== requestHash) throw error(409, 'VISUAL_REQUEST_CONFLICT', 'This request has already been used for a different change.');
  return fields(row);
}

async function save(action, id, body) {
  const creating = action === 'create', archiving = action === 'archive';
  const visualId = creating ? null : uuid(id);
  keys(body, ['requestId', ...(creating ? [] : ['expectedVersion']),
    ...(archiving ? ['archived'] : ['name', 'aliases', 'category', 'dataUrl'])]);
  const requestId = uuid(body.requestId);
  const expected = creating ? 0 : body.expectedVersion;
  if (!creating && (!Number.isSafeInteger(expected) || expected < 1 || expected >= Number.MAX_SAFE_INTEGER)) {
    throw invalid('Specify the version being edited.');
  }
  if (archiving && typeof body.archived !== 'boolean') throw invalid('Choose archive or restore.');
  const meta = archiving ? null : details(body);
  const upload = creating || body.dataUrl !== undefined ? file(body.dataUrl) : null;
  const requestHash = hash(JSON.stringify([action, visualId, expected, meta, upload?.sha256, body.archived]));
  await ready();
  const prior = await Revision.findById(requestId).lean();
  if (prior) return receipt(prior, requestHash);

  const current = creating ? null : await Revision.findOne({ visualId }).sort({ version: -1 }).lean();
  if (!creating && !current) throw missing();
  if (current && (expected !== current.version || (archiving ? current.archived === body.archived : current.archived))) {
    // The identical request can have completed since our first receipt read.
    const accepted = await Revision.findById(requestId).lean();
    if (accepted) return receipt(accepted, requestHash);
    throw conflict();
  }
  const version = expected + 1;
  const labels = meta || details(current);
  let content;
  if (upload && upload.sha256 !== current?.sha256) {
    content = { contentVersion: version, ...await verify(upload) };
  } else {
    if (meta && JSON.stringify(meta) === JSON.stringify(details(current))) throw duplicate(current, current.sha256);
    const { sha256, contentVersion, mime, width, height } = current;
    content = { sha256, contentVersion, mime, width, height };
  }
  try {
    const row = await Revision.create({
      _id: requestId, requestHash, visualId: visualId || randomUUID(), version, ...labels, ...content,
      archived: archiving && body.archived, searchText: [labels.name, ...labels.aliases, labels.category].map(fold).join('\n')
    });
    return fields(row);
  } catch (err) {
    if (err.code !== 11000) throw err;
    // Either this exact request won, a different request won the next
    // revision, or the content already belongs to a saved visual.
    const accepted = await Revision.findById(requestId).lean();
    if (accepted) return receipt(accepted, requestHash);
    if (err.keyPattern?.sha256) {
      const source = await Revision.findOne({ sha256: content.sha256, original: { $exists: true } }).select('visualId').lean();
      const latest = source && await Revision.findOne({ visualId: source.visualId }).sort({ version: -1 }).lean();
      if (latest) throw duplicate(latest, content.sha256);
    }
    throw conflict();
  }
}

async function image(id, number, thumbnail = false) {
  const visualId = uuid(id), version = integer(number, 1, Number.MAX_SAFE_INTEGER);
  const row = await Revision.findOne({ visualId, version }).select('contentVersion mime sha256').lean();
  if (!row) throw missing();
  const data = await Revision.findOne({ visualId, version: row.contentVersion, sha256: row.sha256 })
    .select(thumbnail ? 'thumbnail thumbnailHash' : 'original').lean();
  const buffer = thumbnail ? data?.thumbnail : data?.original;
  const bytes = Buffer.isBuffer(buffer) ? buffer : buffer?.buffer;
  if (!Buffer.isBuffer(bytes) || hash(bytes) !== (thumbnail ? data.thumbnailHash : row.sha256)) {
    throw error(503, 'VISUAL_UNAVAILABLE', 'The stored image could not be verified.');
  }
  return { bytes, mime: thumbnail ? 'image/png' : row.mime };
}

module.exports = { list, save, image };
