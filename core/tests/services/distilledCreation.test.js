'use strict';
const { createHash } = require('node:crypto');
const { creationGraph, validateCreation } = require('../../src/services/images/distilledCreation');

const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const captionInstruction = 'Écrire une description.\n';
const profile = Object.freeze({
  family: 'flux3-distilled', creationOnly: true, steps: 16,
  diffusion: 'image.safetensors', encoder: 'text.safetensors', captioner: 'scene.safetensors', vae: 'decoder.safetensors',
  captionInstruction, captionInstructionSha256: sha(captionInstruction)
});
const request = Object.freeze({ prompt: 'A red canoe', seed: 42, width: 2048, height: 2048 });
const build = (p = profile, r = request) => creationGraph(p, r, [], 'synthetic');

test('v3 freezes the graph bytes and keeps caption preview separate from image conditioning', () => {
  const graph = build();
  expect(sha(JSON.stringify(graph))).toBe('c08aafd591984b12409ee7a7a3582cf40eb7138fde3927deba72fd9a97c291d6');
  expect(graph.model.inputs).toEqual({ unet_name: profile.diffusion, weight_dtype: 'default' });
  expect(graph.shift.inputs).toEqual({ model: ['model', 0], base_shift: Math.log(16), max_shift: Math.log(16), width: 1024, height: 1024 });
  expect(graph.captioner.inputs).toEqual({ clip_name: profile.captioner, type: 'flux3', device: 'default' });
  expect(graph.caption).toMatchObject({ class_type: 'TextGenerate', inputs: {
    clip: ['captioner', 0], prompt: request.prompt, system_prompt: captionInstruction, max_length: 3584,
    'sampling_mode.repetition_penalty': 1, 'sampling_mode.presence_penalty': 1.5, 'sampling_mode.seed': 758781618552631
  } });
  expect(graph.caption_preview).toEqual({ class_type: 'PreviewAny', inputs: { source: ['caption', 0] } });
  expect(graph.text.inputs).toEqual({ clip: ['clip', 0], text: ['caption', 0] });
  expect(graph.empty.inputs).toEqual({ clip: ['clip', 0], text: '' });
  expect(graph.latent.inputs).toEqual({ width: 2048, height: 2048, batch_size: 1 });
  expect(graph.sample.inputs).toEqual({ model: ['shift', 0], positive: ['text', 0], negative: ['empty', 0], latent_image: ['latent', 0],
    seed: 42, steps: 16, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 });
  expect(graph.save.inputs).toEqual({ images: ['decode', 0], filename_prefix: 'agentx/synthetic' });
});

test('builder uses the canonical prompt only, ignoring validated presentation and brief metadata', () => {
  const p = { ...profile, id: 'fixture', label: 'Fixture', recipe: { id: 'test', version: '1' }, maxPixels: 4194304,
    qualifiedSizes: [{ width: 2048, height: 2048 }], presentation: { description: 'Synthetic' }, license: 'test' };
  const r = { ...request, visualPrompt: 'Different draft', constraints: {}, textPolicy: {} };
  expect(build(p, r)).toStrictEqual(build());
  const modified = build();
  modified.caption.inputs.prompt = 'new';
  expect(build().caption.inputs.prompt).toBe(request.prompt);
});

test('the requested seed and latent dimensions vary independently of caption sampling and shift', () => {
  const r = { ...request, width: 256, height: 512, seed: 0 };
  const graph = creationGraph(profile, r, [], '__PROMPT_ID__');
  expect(graph.latent.inputs).toEqual({ width: 256, height: 512, batch_size: 1 });
  expect(graph.sample.inputs.seed).toBe(0);
  expect(graph.caption).toEqual(build().caption);
  expect(graph.shift).toEqual(build().shift);
  expect(graph.save.inputs.filename_prefix).toBe('agentx/__PROMPT_ID__');
});

test.each([
  { family: 'klein' }, { creationOnly: false }, { creationOnly: undefined }, { steps: 15 }, { steps: '16' },
  { weightDtype: 'fp16' }, { sampling: 'other' }, { cfg: 7 }, { graph: {} }, { captionSeed: 1 },
  { diffusion: '../image.safetensors' }, { encoder: ['text.safetensors'] }, { captioner: profile.encoder },
  { captioner: 'other.bin' }, { vae: '' }, { vae: 'a'.repeat(244) + '.safetensors' }
])('rejects an invalid profile or execution override %j', fields => {
  const changed = { ...profile, ...fields };
  expect(() => validateCreation(changed)).toThrow();
  expect(() => build(changed)).toThrow();
});

test('hashes the exact manifest instruction without normalizing, trimming or logging its contents', () => {
  for (const change of [
    { captionInstruction: captionInstruction.trim() }, { captionInstruction: captionInstruction.normalize('NFD') },
    { captionInstruction: ['node', 0] }, { captionInstructionSha256: undefined },
    { captionInstructionSha256: profile.captionInstructionSha256.toUpperCase() },
    ...['', '  ', '\0', '\ud800'].map(value => ({ captionInstruction: value, captionInstructionSha256: sha(value) }))
  ]) {
    expect(() => validateCreation({ ...profile, ...change })).toThrow(/^Invalid distilled caption instruction or digest$/);
  }
});

test.each([
  { prompt: ' ' }, { prompt: 'x'.repeat(8001) }, { prompt: ['text', 0] },
  { seed: -1 }, { seed: 2.5 }, { seed: Number.MAX_SAFE_INTEGER + 1 },
  { width: 224 }, { height: 257 }, { width: 2080 }, { height: '1024' },
  { references: ['photo.png'] }, { parent: {} }, { graph: {} }, { steps: 20 }, { system_prompt: 'other' }
])('rejects an invalid request or a graph override, case %#', fields => {
  expect(() => build(profile, { ...request, ...fields })).toThrow('Invalid distilled creation request');
});

test('refuses edits, malformed reference lists, unsafe output identifiers and oversized serialized graphs', () => {
  for (const refs of [['one.png'], ['one.png', 'two.png'], {}, null, undefined]) {
    expect(() => creationGraph(profile, request, refs, 'synthetic')).toThrow('does not accept references');
  }
  for (const id of ['', '../dir', '/absolute', 'a/b', 123, null]) {
    expect(() => creationGraph(profile, request, [], id)).toThrow('Invalid distilled creation request');
  }
  const large = 'é'.repeat(32768);
  expect(() => build({ ...profile, captionInstruction: large, captionInstructionSha256: sha(large) })).toThrow('export limit');
});
