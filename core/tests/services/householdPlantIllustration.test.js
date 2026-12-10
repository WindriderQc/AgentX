'use strict';

const crypto = require('crypto');
const Plant = require('../../models/HouseholdPlant');
const plants = require('../../src/services/householdPlantService');
const { createPlantIllustrations, illustrationPrompt } = require('../../src/services/householdPlantIllustration');

// Synthetic image bytes; never a household picture.
const BYTES = Buffer.from('synthetic illustration bytes');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');

function fakeImages({ configured = true } = {}) {
  const operations = new Map();
  return {
    operations,
    status: () => ({ configured, conversationProfile: configured ? { id: 'quick', width: 768, height: 768 } : null }),
    accept: jest.fn(async body => { const id = `op-${operations.size + 1}`; operations.set(id, { id, actionKey: body.actionKey, state: 'queued', body }); return { id, state: 'queued' }; }),
    getForAction: jest.fn(async (id, actionKey) => {
      const op = operations.get(id);
      if (!op || op.actionKey !== actionKey) throw Object.assign(new Error('unknown'), { statusCode: 404 });
      return op;
    }),
    image: jest.fn(async () => ({ bytes: BYTES, mimeType: 'image/png' }))
  };
}
const finish = (images, id, bytesSha = SHA) => Object.assign(images.operations.get(id),
  { state: 'completed', runtimeRestored: true, artifact: { sha256: bytesSha, mimeType: 'image/png' } });

describe('plant illustrations (#1707)', () => {
  beforeEach(async () => { await Plant.deleteMany({}); });

  test('the prompt is the family prefix and the species alone, never the nickname', () => {
    const prompt = illustrationPrompt({ nickname: 'Gérard le grand', identification: { commonName: 'Pothos doré' } });
    expect(prompt.startsWith('Age-appropriate illustration for children. No text, letters or words in the picture.\n')).toBe(true);
    expect(prompt).toContain('Pothos doré houseplant');
    expect(prompt).not.toContain('Gérard');
    expect(illustrationPrompt({ nickname: 'X' })).toContain('green leafy houseplant');
  });

  test('a request draws once through local images, becomes ready, and its bytes are checked against the receipt', async () => {
    const images = fakeImages(), illustrations = createPlantIllustrations({ images });
    const { plant } = await plants.create({ nickname: 'Fougère', identification: { commonName: 'Fougère de Boston', source: 'parent' } });
    const first = await illustrations.request({ id: plant.id });
    expect(images.accept).toHaveBeenCalledTimes(1);
    const [body] = images.accept.mock.calls[0];
    expect(body).toMatchObject({ profile: 'quick', width: 768, height: 768, actionKey: expect.stringMatching(/^household-plant:[a-f0-9]{40}$/) });
    expect(body).not.toHaveProperty('conversation');
    expect(first.plant.illustration).toMatchObject({ state: 'requested', epoch: 1, operationId: 'op-1' });
    expect(await illustrations.request({ id: plant.id })).toMatchObject({ duplicate: true });
    expect(images.accept).toHaveBeenCalledTimes(1);
    await expect(illustrations.image({ id: plant.id, view: 'manage' })).rejects.toMatchObject({ code: 'PLANT_ILLUSTRATION_NOT_READY' });

    finish(images, 'op-1');
    const ready = await illustrations.refresh(await Plant.findById(plant.id).lean());
    expect(ready.illustration).toMatchObject({ state: 'ready', sha256: SHA, mimeType: 'image/png' });
    const picture = await illustrations.image({ id: plant.id, view: 'manage' });
    expect(picture.data.equals(BYTES)).toBe(true);
    // A draft's illustration is the parent's alone.
    await expect(illustrations.image({ id: plant.id })).rejects.toMatchObject({ status: 404 });

    // Drawing another uses a new idempotency key; removing it clears the card.
    await illustrations.request({ id: plant.id });
    expect(images.accept.mock.calls[1][0].actionKey).not.toBe(body.actionKey);
    expect((await Plant.findById(plant.id).lean()).illustration).toMatchObject({ state: 'requested', epoch: 2 });
    expect((await illustrations.remove({ id: plant.id })).plant.illustration).toBeNull();
  });

  test('a tampered archive, a failed drawing, a retired plant and an instance without local images are all refused', async () => {
    const images = fakeImages(), illustrations = createPlantIllustrations({ images });
    const { plant } = await plants.create({ nickname: 'Cactus' });
    await illustrations.request({ id: plant.id });
    finish(images, 'op-1', 'f'.repeat(64));
    await expect(illustrations.image({ id: plant.id, view: 'manage' })).rejects.toMatchObject({ status: 503, code: 'PLANT_ILLUSTRATION_INTEGRITY' });

    await illustrations.remove({ id: plant.id });
    await illustrations.request({ id: plant.id });
    Object.assign(images.operations.get('op-2'), { state: 'failed', error: 'worker unavailable' });
    expect((await illustrations.refresh(await Plant.findById(plant.id).lean())).illustration).toMatchObject({ state: 'failed', error: 'worker unavailable' });

    await expect(createPlantIllustrations({ images: fakeImages({ configured: false }) }).request({ id: plant.id }))
      .rejects.toMatchObject({ status: 503, code: 'PLANT_ILLUSTRATION_UNAVAILABLE' });
    expect(createPlantIllustrations({ images: fakeImages({ configured: false }) }).available()).toBe(false);
    await Plant.updateOne({ _id: plant.id }, { $set: { status: 'retired' } });
    await expect(illustrations.request({ id: plant.id })).rejects.toMatchObject({ status: 409, code: 'PLANT_RETIRED' });
  });

  test('children see a ready illustration only on a published card without a photo', async () => {
    const { childPlant, managedPlant } = require('../../src/domains/household/plants');
    const ready = { _id: '0123456789abcdef01234567', nickname: 'Fougère', status: 'published', photos: [],
      illustration: { state: 'ready', sha256: SHA, operationId: 'op-1' } };
    expect(childPlant(ready).illustration).toEqual({ url: '/api/family/plants/0123456789abcdef01234567/illustration' });
    expect(childPlant({ ...ready, photos: [{ _id: 'abcdefabcdefabcdefabcdef' }] }).illustration).toBeNull();
    expect(childPlant({ ...ready, illustration: { state: 'requested' } }).illustration).toBeNull();
    const requested = managedPlant({ ...ready, illustration: { state: 'requested', requestedAt: new Date('2026-12-10T12:00:00Z') } }).illustration;
    expect(requested).toMatchObject({ state: 'requested' });
    expect(requested).not.toHaveProperty('url');
    expect(JSON.stringify(childPlant(ready))).not.toMatch(/op-1|sha256/);
  });
});
