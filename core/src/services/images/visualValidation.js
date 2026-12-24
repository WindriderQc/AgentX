'use strict';

const { createHash } = require('node:crypto');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_EDGE = 8192;
const hash = value => createHash('sha256').update(value).digest('hex');
const error = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const invalid = message => error(400, 'VISUAL_INVALID', message);
const missing = () => error(404, 'VISUAL_NOT_FOUND', 'This visual or version is unavailable.');
const conflict = () => error(409, 'VISUAL_CONFLICT', 'The visual has changed. Refresh the library and check this version.');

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

function integer(value, min, max) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(value) ||
      Number(value) < min || Number(value) > max) throw invalid('Invalid page or version number.');
  return Number(value);
}

module.exports = { MAX_BYTES, MAX_PIXELS, MAX_EDGE, hash, error, invalid, missing, conflict, keys, uuid, label, integer };
