'use strict';

// A child-friendly illustration for a plant card without a photo (#1707). The
// parent asks for it; local images draw it through the heavy-work queue with the
// family prefix, from the species alone (never the nickname, so no text appears
// in the picture). The card keeps the receipt; the archive keeps the bytes.

const crypto = require('crypto');
const Plant = require('../../models/HouseholdPlant');

const PREFIX = 'Age-appropriate illustration for children. No text, letters or words in the picture.\n';
// A request that has not finished after this long may be asked again.
const STALE_MS = 30 * 60 * 1000;
const FAILED_STATES = Object.freeze(['failed', 'cancelled', 'archive_failed', 'unknown']);
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });

function illustrationPrompt(plant) {
  const species = String(plant.identification?.commonName || '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'green leafy';
  return `${PREFIX}A friendly, colourful picture-book drawing of a ${species} houseplant in a simple pot, soft light, plain background.`;
}

function createPlantIllustrations({ images = require('./images/imageService'), now = () => new Date() } = {}) {
  async function find(id) {
    const plant = await Plant.findById(String(id)).lean().catch(() => null);
    if (!plant) throw failure(404, 'PLANT_NOT_FOUND', 'Plant not found');
    return plant;
  }

  /** Whether this instance can draw illustrations at all. */
  function available() {
    const status = images.status();
    return Boolean(status.configured && status.conversationProfile);
  }

  // Brings a requested illustration's state in line with its image operation.
  async function refresh(plant) {
    const value = plant.illustration;
    if (value?.state !== 'requested') return plant;
    let op;
    try { op = await images.getForAction(value.operationId, value.actionKey); }
    catch { return plant; }
    const set = op.state === 'completed' && op.runtimeRestored === true && /^[a-f0-9]{64}$/.test(op.artifact?.sha256 || '')
      ? { 'illustration.state': 'ready', 'illustration.readyAt': now(), 'illustration.sha256': op.artifact.sha256, 'illustration.mimeType': op.artifact.mimeType }
      : FAILED_STATES.includes(op.state) ? { 'illustration.state': 'failed', 'illustration.error': String(op.error || op.state).slice(0, 200) } : null;
    if (!set) return plant;
    return (await Plant.findOneAndUpdate({ _id: plant._id, 'illustration.operationId': value.operationId }, { $set: set }, { new: true }).lean()) || plant;
  }

  /** Asks for a new illustration; a request still drawing is returned as is. */
  async function request(input = {}) {
    const plant = await refresh(await find(input.id));
    if (plant.status === 'retired') throw failure(409, 'PLANT_RETIRED', 'This plant is retired.');
    const status = images.status();
    if (!status.configured || !status.conversationProfile) {
      throw failure(503, 'PLANT_ILLUSTRATION_UNAVAILABLE', 'Local images are not configured on this instance.');
    }
    const current = plant.illustration;
    if (current?.state === 'requested' && now() - new Date(current.requestedAt) < STALE_MS) return { plant, duplicate: true };
    const epoch = (current?.epoch || 0) + 1;
    const actionKey = `household-plant:${crypto.createHash('sha256').update(`${plant._id}:${epoch}`).digest('hex').slice(0, 40)}`;
    const profile = status.conversationProfile;
    const op = await images.accept({ actionKey, prompt: illustrationPrompt(plant), profile: profile.id, width: profile.width, height: profile.height });
    const saved = await Plant.findOneAndUpdate({ _id: plant._id }, { $set: { illustration: {
      operationId: String(op.id), actionKey, epoch, state: 'requested', requestedAt: now() } } }, { new: true }).lean();
    return { plant: saved };
  }

  /** The illustration's bytes, checked against the receipt the card keeps. */
  async function image(input = {}) {
    const plant = await refresh(await find(input.id));
    if (input.view !== 'manage' && plant.status !== 'published') throw failure(404, 'PLANT_NOT_FOUND', 'Plant not found');
    const value = plant.illustration;
    if (value?.state !== 'ready') throw failure(404, 'PLANT_ILLUSTRATION_NOT_READY', 'No illustration is ready for this plant.');
    const { bytes, mimeType } = await images.image(value.operationId);
    const data = Buffer.from(bytes);
    if (crypto.createHash('sha256').update(data).digest('hex') !== value.sha256) {
      throw failure(503, 'PLANT_ILLUSTRATION_INTEGRITY', 'The illustration could not be verified.');
    }
    return { data, mimeType: mimeType || value.mimeType, sha256: value.sha256 };
  }

  /** Removes the illustration from the card; the archived image stays in the Atelier. */
  async function remove(input = {}) {
    const plant = await find(input.id);
    return { plant: await Plant.findOneAndUpdate({ _id: plant._id }, { $set: { illustration: null } }, { new: true }).lean() };
  }

  return Object.freeze({ available, illustrationPrompt, refresh, request, image, remove });
}

module.exports = { createPlantIllustrations, illustrationPrompt };
