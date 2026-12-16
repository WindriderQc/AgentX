'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { PNG } = require('pngjs');
const { loadConfig, candidates } = require('../../src/services/images/config');
const { validate, status } = require('../../src/services/images/imageService');
const { describe } = require('../../src/services/images/workshopPresentation');
const { buildExecution } = require('../../src/services/images/recipeExecution');
const { validateGraph } = require('../../src/services/images/exportGraphV3');
const { createComfyClient } = require('../../src/services/images/comfyClient');

const saved = process.env.LOCAL_IMAGES_CONFIG;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-profile-'));
const sha = input => crypto.createHash('sha256').update(input).digest('hex');
const captionInstruction = 'Expand this synthetic brief';
const body = { actionKey: 'fixture-create', prompt: 'A canoe', seed: 4 };
const parent = { operationId: crypto.randomUUID(), sha256: sha('example') };
const shared = { diffusion: 'model.safetensors', encoder: 'encoder.safetensors', vae: 'decoder.safetensors', maxPixels: 1048576 };
const candidate = { ...shared, family: 'flux3-distilled', steps: 16, creationOnly: true, captioner: 'scene.safetensors',
  captionInstruction, captionInstructionSha256: sha(captionInstruction), recipe: { id: 'creation', version: '1' },
  qualifiedSizes: [{ width: 1024, height: 1024 }] };
const manifest = {
  defaultProfile: 'general', creationProfile: 'creator',
  profiles: { general: { ...shared, family: 'klein', steps: 4 }, creator: candidate },
  workers: ['general', 'creator'].map((id, i) => ({ id, profiles: [id], url: 'http://localhost:' + (8300 + i),
    ollamaHosts: ['http://localhost:' + (8100 + i)] }))
};
function config(overrides = {}) {
  process.env.LOCAL_IMAGES_CONFIG = path.join(directory, 'manifest.json');
  fs.writeFileSync(process.env.LOCAL_IMAGES_CONFIG, JSON.stringify({ ...manifest, ...overrides }));
  return loadConfig();
}
afterAll(() => {
  fs.rmSync(directory, { recursive: true });
  if (saved === undefined) delete process.env.LOCAL_IMAGES_CONFIG;
  else process.env.LOCAL_IMAGES_CONFIG = saved;
});

test('Family creation is independent of the studio default and requires a qualified square', () => {
  config();
  expect(status().familyCreationProfile).toBeUndefined();
  config({ creationProfile: undefined, familyCreationProfile: 'creator' });
  expect(status().familyCreationProfile).toEqual({ id: 'creator', width: 1024, height: 1024 });
  expect(status().conversationProfile.id).toBe('general');
  for (const id of ['absent', 'general', 'constructor', null]) expect(() => config({ familyCreationProfile: id })).toThrow(/Family/);
  expect(() => config({ familyCreationProfile: 'creator', profiles: { ...manifest.profiles, creator: {
    ...candidate, qualifiedSizes: [{ width: 512, height: 512 }] } } })).toThrow(/Family/);
});

test('only unpinned creations at a listed size use the creation worker', () => {
  const c = config();
  const select = changes => validate({ ...body, ...changes }, c);
  const selected = select({});
  expect(selected.profile.id).toBe('creator');
  expect(candidates(c, selected.profile.id).map(w => w.worker.id)).toEqual(['creator']);
  expect(select({ profile: 'creator' }).requestHash).toBe(selected.requestHash);
  const png = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) }).toString('base64');
  for (const changes of [{ profile: 'general' }, { parent }, { width: 512 }, { references: [png] }]) {
    expect(select(changes).profile.id).toBe('general');
  }
  expect(() => select({ profile: 'creator', parent })).toThrow(/référence/);
  expect(() => select({ profile: 'creator', referenceSelection: [{}] })).toThrow(/référence/);
  expect(() => select({ profile: 'creator', width: 512 })).toThrow(/qualified/);
  expect(() => select({ profile: 'constructor' })).toThrow(/inconnu/);
  expect(validate(body, config({ creationProfile: undefined })).profile.id).toBe('general');
});

test('the workshop exposes usable formats and the captioner without the system instruction', () => {
  const c = config();
  const info = describe(c);
  expect(info.profiles[1]).toMatchObject({ captioner: candidate.captioner, creationOnly: true, qualifiedSizes: candidate.qualifiedSizes });
  for (const result of [info, status()]) {
    expect(result.creationProfile).toBe('creator');
    expect(JSON.stringify(result)).not.toContain(captionInstruction);
  }
});

test.each([
  { qualifiedSizes: [] }, { qualifiedSizes: [{ width: 2048, height: 1024 }] }, { qualifiedSizes: Array(2).fill(candidate.qualifiedSizes[0]) },
  { recipe: undefined }, { creationOnly: false }, { captionInstructionSha256: sha('other') }, { captioner: shared.encoder }
])('a malformed creation profile fails before selection %j', change => {
  expect(() => config({ profiles: { ...manifest.profiles, creator: { ...candidate, ...change } } })).toThrow();
});

test('an uninstalled profile and a creation-only general default cannot be selected', () => {
  for (const overrides of [{ creationProfile: 'absent' }, { defaultProfile: 'creator' }, { creationProfile: 'general' },
    { workers: manifest.workers.slice(0, 1) }]) expect(() => config(overrides)).toThrow();
});

test('the archived graph is checked against its own stored recipe, including rehashed changes', () => {
  const { profile, request } = validate(body, config());
  const id = crypto.randomUUID();
  const execution = buildExecution(profile, request, [], id);
  const op = { _id: id, profile, request, execution };
  expect(execution.builder.version).toBe(3);
  expect(validateGraph(op, 0)).toEqual(Buffer.from(JSON.stringify(execution.graph)));
  expect(() => validateGraph(op, 1)).toThrow();
  expect(() => validateGraph({ ...op, profile: { ...profile, qualifiedSizes: [] } }, 0)).toThrow();
  execution.graph.sample.inputs.steps = 1;
  execution.graphSha256 = sha(JSON.stringify(execution.graph));
  expect(() => validateGraph(op, 0)).toThrow();
});

test('a worker must expose the captioner and compatible nodes before dispatch', async () => {
  const names = [shared.encoder];
  const nodes = { UNETLoader: { input: { required: { unet_name: [[shared.diffusion]] } } },
    CLIPLoader: { input: { required: { clip_name: [names] } } },
    VAELoader: { input: { required: { vae_name: [[shared.vae]] } } } };
  const client = createComfyClient('http://localhost:8111', async url => ({ ok: true,
    text: async () => JSON.stringify(url.endsWith('object_info') ? nodes : {}) }));
  await expect(client.ready(candidate)).rejects.toThrow(/captioner/);
  names.push(candidate.captioner);
  await expect(client.ready(candidate)).rejects.toThrow(/Incompatible/);
});
