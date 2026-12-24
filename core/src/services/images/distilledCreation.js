'use strict';
// Frozen builder v3. Export verifies historical graph bytes against this same
// recipe. Any graph or validation change requires a new builder version.
const { createHash } = require('node:crypto');

const components = ['diffusion', 'encoder', 'captioner', 'vae'];
const profileFields = new Set([
  ...components, 'family', 'creationOnly', 'steps', 'captionInstruction', 'captionInstructionSha256',
  'id', 'label', 'recipe', 'license', 'maxPixels', 'qualifiedSizes', 'presentation'
]);
const requestFields = new Set(['prompt', 'width', 'height', 'seed', 'visualPrompt', 'constraints', 'textPolicy']);
const fieldsMatch = (value, fields) => value && typeof value === 'object'
  && [null, Object.prototype].includes(Object.getPrototypeOf(value))
  && Object.keys(value).every(key => fields.has(key));

function validateCreation(profile) {
  if (!fieldsMatch(profile, profileFields) || profile.family !== 'flux3-distilled'
      || profile.creationOnly !== true || profile.steps !== 16) {
    throw new Error('Invalid distilled creation profile');
  }
  const files = components.map(role => profile[role]);
  if (files.some(file => typeof file !== 'string' || file.length > 255 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.safetensors$/.test(file))
      || new Set(files).size !== files.length) {
    throw new Error('Invalid distilled creation components');
  }
  const { captionInstruction, captionInstructionSha256 } = profile;
  if (typeof captionInstruction !== 'string' || !captionInstruction.trim() || captionInstruction.length > 65536
      || !captionInstruction.isWellFormed() || captionInstruction.includes('\0')
      || typeof captionInstructionSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(captionInstructionSha256)
      || createHash('sha256').update(captionInstruction, 'utf8').digest('hex') !== captionInstructionSha256) {
    throw new Error('Invalid distilled caption instruction or digest');
  }
}

function creationGraph(profile, request, references, id) {
  validateCreation(profile);
  if (!Array.isArray(references) || references.length) throw new Error('Distilled creation does not accept references');
  if (!fieldsMatch(request, requestFields) || typeof request.prompt !== 'string' || !request.prompt.trim()
      || request.prompt.length > 8000 || !Number.isSafeInteger(request.seed) || request.seed < 0
      || ![request.width, request.height].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 32 === 0)
      || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error('Invalid distilled creation request');
  }

  const { prompt, width, height, seed } = request;
  const graph = {};
  const add = (key, class_type, inputs) => {
    graph[key] = { class_type, inputs };
    return [key, 0];
  };
  const model = add('model', 'UNETLoader', { unet_name: profile.diffusion, weight_dtype: 'default' });
  // Equal shifts pin the official alpha of 16 at every output resolution.
  const shift = Math.log(16);
  const shifted = add('shift', 'ModelSamplingFlux', { model, max_shift: shift, base_shift: shift, width: 1024, height: 1024 });
  const clip = add('clip', 'CLIPLoader', { clip_name: profile.encoder, type: 'flux3', device: 'default' });
  const captioner = add('captioner', 'CLIPLoader', { clip_name: profile.captioner, type: 'flux3', device: 'default' });
  const vae = add('vae', 'VAELoader', { vae_name: profile.vae });
  // Caption sampling is fixed independently of the user's image seed.
  const caption = add('caption', 'TextGenerate', {
    clip: captioner, prompt, system_prompt: profile.captionInstruction,
    max_length: 3584, sampling_mode: 'on', 'sampling_mode.temperature': 1, 'sampling_mode.top_k': 1,
    'sampling_mode.top_p': 0.95, 'sampling_mode.min_p': 0, 'sampling_mode.repetition_penalty': 1,
    'sampling_mode.seed': 758781618552631, 'sampling_mode.presence_penalty': 1.5,
    thinking: false, use_default_template: true, mtp: 'off'
  });
  add('caption_preview', 'PreviewAny', { source: caption });
  const positive = add('text', 'CLIPTextEncode', { clip, text: caption });
  const negative = add('empty', 'CLIPTextEncode', { clip, text: '' });
  const latent_image = add('latent', 'EmptyFlux2LatentImage', { width, height, batch_size: 1 });
  const samples = add('sample', 'KSampler', { model: shifted, positive, negative, latent_image, seed, steps: profile.steps,
    cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 });
  const images = add('decode', 'VAEDecode', { samples, vae });
  add('save', 'SaveImage', { images, filename_prefix: `agentx/${id}` });
  if (Buffer.byteLength(JSON.stringify(graph)) > 65536) throw new Error('Distilled creation graph exceeds the export limit');
  return graph;
}

module.exports = { creationGraph, validateCreation };
