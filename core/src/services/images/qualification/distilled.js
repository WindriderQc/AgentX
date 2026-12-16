'use strict';
// Offline candidate. This module is intentionally outside config, submission
// and replay. Its graph is an adapter for inspection, not a runtime grant.
const { createHash } = require('node:crypto');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function captionInstruction(bytes, expected) {
  if (!bytes || sha256(bytes) !== expected?.sha256) throw new Error('Template digest mismatch');
  const document = JSON.parse(bytes);
  const groups = [document, ...(document.definitions?.subgraphs || [])];
  const matches = groups.flatMap(group => group.nodes).filter(node => node?.type === 'PrimitiveStringMultiline')
    .map(node => node.widgets_values?.[0]).filter(value => typeof value === 'string' && value && sha256(value) === expected.systemSha256);
  if (matches.length !== 1) throw new Error('Expected one pinned caption instruction');
  return matches[0];
}

function candidateGraph(profile, request, references, instruction) {
  if (profile.family !== 'flux3-distilled' || profile.steps !== 16 || profile.weightDtype || profile.sampling
      || !profile.captioner || !instruction || references.length > 2) throw new Error('Unsupported qualification recipe');
  const graph = {};
  const add = (id, class_type, inputs) => {
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  const model = add('model', 'UNETLoader', { unet_name: profile.diffusion, weight_dtype: 'default' });
  const clip = add('clip', 'CLIPLoader', { clip_name: profile.encoder, type: 'flux3', device: 'default' });
  const captioner = add('captioner', 'CLIPLoader', { clip_name: profile.captioner, type: 'flux3', device: 'default' });
  const vae = add('vae', 'VAELoader', { vae_name: profile.vae });
  // TextGenerateV2 takes image1...N, ReferenceMultiLatent takes image0...N-1.
  // Reuse each decoded input directly to preserve different reference aspect ratios.
  const captions = {}, edits = {};
  references.forEach((image, i) => {
    const ref = add('ref' + i, 'LoadImage', { image });
    captions['images.image' + (i + 1)] = ref;
    edits['images.image' + i] = ref;
  });
  const text = add('caption', 'TextGenerateV2', {
    clip: captioner, prompt: request.prompt, system_prompt: instruction, ...captions,
    max_length: 3584, sampling_mode: 'on', 'sampling_mode.temperature': 1,
    'sampling_mode.top_k': 1, 'sampling_mode.top_p': 0.95, 'sampling_mode.min_p': 0,
    'sampling_mode.repetition_penalty': 1.05, 'sampling_mode.presence_penalty': references.length ? 0 : 1.5,
    'sampling_mode.seed': 0, thinking: false, use_default_template: true, mtp: 'off'
  });
  let positive = add('text', 'CLIPTextEncode', { clip, text });
  let negative, latent;
  if (references.length) {
    const zero = add('zero', 'ConditioningZeroOut', { conditioning: positive });
    positive = add('references', 'ReferenceMultiLatent', { positive, negative: zero, vae,
      resolution: 'resize', 'resolution.megapixels': request.width * request.height / 1048576, ...edits });
    negative = ['references', 1];
    latent = ['references', 2];
  } else {
    negative = add('empty', 'CLIPTextEncode', { clip, text: '' });
    latent = add('latent', 'EmptyFlux2LatentImage', { width: request.width, height: request.height, batch_size: 1 });
  }
  const samples = add('sample', 'KSampler', { model, positive, negative, latent_image: latent, seed: request.seed,
    steps: profile.steps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 });
  const images = add('decode', 'VAEDecode', { samples, vae });
  add('save', 'SaveImage', { images, filename_prefix: 'agentx/qualification' });
  return graph;
}
module.exports = { candidateGraph, captionInstruction, sha256 };
