'use strict';
const { checkRecipes } = require('../../src/services/images/qualification/check');
const { candidateGraph, captionInstruction, sha256 } = require('../../src/services/images/qualification/distilled');
const { graphIssues } = require('../../src/services/images/qualification/graphCheck');
const { buildExecution } = require('../../src/services/images/recipeExecution');

const request = { prompt: 'two objects', width: 1024, height: 1024, seed: 1729 };
const files = { diffusion: 'image.safetensors', encoder: 'text.safetensors', captioner: 'scene.safetensors', vae: 'decoder.safetensors' };
const profile = { family: 'flux3-distilled', steps: 16, ...files };
const scalar = type => [type];
const combo = (...values) => [values];
const dynamic = (key, required) => ['COMFY_DYNAMICCOMBO_V3', { options: [{ key, inputs: { required } }] }];
const list = spec => ['COMFY_AUTOGROW_V3', { template: { input: { required: { image: ['IMAGE'] } }, ...spec } }];
const node = (output, required, optional = {}) => ({ output, input: { required, optional } });
const int = scalar('INT'), float = scalar('FLOAT'), string = scalar('STRING'), bool = scalar('BOOLEAN');
const vae = scalar('VAE'), clip = scalar('CLIP'), model = scalar('MODEL'), conditioning = scalar('CONDITIONING');
const dimensions = { width: int, height: int, batch_size: int };
function catalogue() {
  return {
    UNETLoader: node(['MODEL'], { unet_name: combo('old'), weight_dtype: combo('default') }),
    CLIPLoader: node(['CLIP'], { clip_name: combo('old'), type: combo('qwen_image', 'flux3'), device: combo('default') }),
    VAELoader: node(['VAE'], { vae_name: ['COMBO', { options: [] }] }),
    LoadImage: node(['IMAGE'], { image: combo() }),
    CLIPTextEncode: node(['CONDITIONING'], { clip, text: string }),
    ConditioningZeroOut: node(['CONDITIONING'], { conditioning }),
    TextGenerateV2: node(['STRING'], {
      clip, prompt: string, max_length: int,
      sampling_mode: dynamic('on', { temperature: float, top_k: int, top_p: float, min_p: float,
        repetition_penalty: float, presence_penalty: float, seed: int })
    }, { images: list({ names: ['image1', 'image2'], min: 0 }), thinking: bool, use_default_template: bool,
      mtp: combo('off'), system_prompt: string }),
    ReferenceMultiLatent: node(['CONDITIONING', 'CONDITIONING', 'LATENT'], {
      positive: conditioning, resolution: dynamic('resize', { megapixels: ['FLOAT', { min: 0.01, max: 16 }] })
    }, { negative: conditioning, vae, images: list({ prefix: 'image', min: 1, max: 2 }) }),
    TextEncodeQwenImage21: node(['CONDITIONING', 'CONDITIONING', 'LATENT'], {
      clip, prompt: string, negative_prompt: string, resolution: int, vae, images: list({ names: ['image_1', 'image_2'], min: 0 })
    }),
    QwenImage21Cache: node(['MODEL'], { model, device: combo('cpu'), dtype: combo('default') }),
    EmptyFlux2LatentImage: node(['LATENT'], dimensions),
    EmptyLatentImage: node(['LATENT'], dimensions),
    KSampler: node(['LATENT'], { model, positive: conditioning, negative: conditioning, latent_image: ['LATENT'], seed: int,
      steps: int, cfg: float, sampler_name: combo('euler'), scheduler: combo('simple'), denoise: float }),
    VAEDecode: node(['IMAGE'], { samples: ['LATENT'], vae }),
    SaveImage: { ...node([], { images: ['IMAGE'], filename_prefix: string }), output_node: true }
  };
}
const template = instruction => Buffer.from(JSON.stringify({ definitions: { subgraphs: [{ nodes: [
  { type: 'PrimitiveStringMultiline', widgets_values: ['example'] },
  { type: 'PrimitiveStringMultiline', widgets_values: [instruction] }
] }] } }));
function fixture() {
  const components = {}, observed = {}, parts = {}, templates = {}, expected = {};
  for (const [key, folder] of Object.entries({ diffusion: 'diffusion_models', encoder: 'text_encoders', captioner: 'text_encoders', vae: 'vae' })) {
    components[key] = { file: folder + '/' + files[key], bytes: 64, sha256: sha256(key) };
    observed[key] = { ...components[key], status: 'verified' };
    parts[key] = key;
  }
  for (const key of ['creation', 'edit']) {
    templates[key] = template(key);
    expected[key] = { sha256: sha256(templates[key]), systemSha256: sha256(key) };
  }
  const nodesBytes = Buffer.from(JSON.stringify(catalogue()));
  const baseline = { family: 'qwen21', steps: 25, installedProfile: 'test', parts: { diffusion: 'diffusion', encoder: 'encoder', vae: 'vae' } };
  return {
    nodesBytes, templates, workerId: 'desk',
    workshop: { profiles: [{ ...files, ...baseline, id: 'test', precision: 'BF16 (declared file)', maxPixels: 1048576 }],
      workers: [{ id: 'desk', profiles: ['test'] }] },
    manifest: { schema: 'agentx.image-check.v1', components, templates: expected,
      recipes: { baseline, candidate: { family: profile.family, steps: 16, parts } } },
    inventory: { schema: 'agentx.image-inventory.v1', components: observed, runtimeVersion: '0.49.0', objectInfoSha256: sha256(nodesBytes) }
  };
}

test('checks all six graphs offline against schemas and verified components, even with stale file lists', () => {
  const setup = fixture();
  const result = checkRecipes(setup);
  expect(result.dispatch).toBe(false);
  expect(result.recipes.baseline.scope).toBe('installed');
  expect(result.recipes.candidate.scope).toBe('candidate');
  for (const entry of Object.values(result.recipes)) {
    expect(entry.problems).toEqual([]);
    expect(entry.staticChecks).toBe('passed');
    expect(entry.shapes.map(s => s.references)).toEqual([0, 1, 2]);
    expect(new Set(entry.shapes.map(s => s.graphSha256)).size).toBe(3);
  }
  expect(checkRecipes(setup)).toEqual(result);
  expect(() => buildExecution(profile, request, [], 'test')).toThrow('Unsupported image profile family');
});

test('keeps separate creation / edit caption settings, first-reference latent and ordered image ports', () => {
  const create = candidateGraph(profile, request, [], 'create scene');
  expect(create.caption.inputs).toMatchObject({ 'sampling_mode.presence_penalty': 1.5, system_prompt: 'create scene', mtp: 'off' });
  expect(create.sample.inputs).toMatchObject({ steps: 16, cfg: 1, sampler_name: 'euler', scheduler: 'simple',
    denoise: 1, latent_image: ['latent', 0], seed: request.seed });
  const edit = candidateGraph(profile, request, ['first', 'second'], 'edit scene');
  expect(edit.caption.inputs).toMatchObject({ 'sampling_mode.presence_penalty': 0,
    'images.image1': ['ref0', 0], 'images.image2': ['ref1', 0], system_prompt: 'edit scene' });
  expect(edit.references.inputs).toMatchObject({ 'images.image0': ['ref0', 0], 'images.image1': ['ref1', 0],
    'resolution.megapixels': 1, vae: ['vae', 0] });
  expect(edit.sample.inputs).toMatchObject({ positive: ['references', 0], negative: ['references', 1], latent_image: ['references', 2] });
  expect(edit.ref0.inputs.image).toBe('first');
  expect(edit.ref1.inputs.image).toBe('second');
  expect(() => candidateGraph(profile, request, ['x', 'y', 'z'], 'test')).toThrow();
  expect(() => candidateGraph({ ...profile, steps: 15 }, request, [], 'test')).toThrow();
});

test('binds caption instructions to their exact bytes and a single matching node per template', () => {
  const setup = fixture();
  const pin = setup.manifest.templates.creation;
  expect(captionInstruction(setup.templates.creation, pin)).toBe('creation');
  expect(() => captionInstruction(setup.templates.edit, pin)).toThrow('digest');
  const duplicate = template('example');
  expect(() => captionInstruction(duplicate, { sha256: sha256(duplicate), systemSha256: sha256('example') })).toThrow('one pinned');
  delete setup.templates.edit;
  const { candidate, baseline } = checkRecipes(setup).recipes;
  expect(candidate.problems).toEqual(['edit: caption template missing or changed']);
  expect(candidate.shapes).toHaveLength(1);
  expect(baseline.staticChecks).toBe('passed');
});

test('component header counts, same sizes, and filenames alone cannot pass', () => {
  const setup = fixture();
  const observed = setup.inventory.components;
  observed.encoder.status = 'header-only';
  observed.diffusion.sha256 = sha256('wrong');
  observed.vae.bytes++;
  delete observed.captioner;
  const { candidate } = checkRecipes(setup).recipes;
  expect(candidate.problems).toEqual(['captioner: unobserved', 'diffusion: identity mismatch', 'encoder: header-only', 'vae: identity mismatch']);
  expect(candidate.shapes.every(s => s.inputsMatch)).toBe(true);
  expect(candidate.staticChecks).toBe('blocked');
});

test('reports changes to baseline, placement, dimensions and loader separately from candidate support', () => {
  const setup = fixture();
  Object.assign(setup.workshop.profiles[0], { diffusion: 'other', maxPixels: 262144, loaderType: 'fp16', steps: 8 });
  setup.workshop.workers[0].profiles = ['unrelated'];
  setup.inventory.runtimeVersion = '0.38.0';
  const { baseline, candidate } = checkRecipes(setup).recipes;
  expect(baseline.problems).toEqual(['Installed loader differs', 'Installed profile cannot render the fixture dimensions',
    'Installed profile differs: diffusion', 'Installed profile differs: steps', 'Worker not eligible for profile']);
  expect(candidate.problems).toEqual(['Runtime predates TextGenerateV2']);
});

test('rejects invalid documents and stale schema bytes before reporting success', () => {
  const setup = fixture();
  expect(() => checkRecipes({ ...setup, manifest: null })).toThrow('Missing inventory');
  expect(() => checkRecipes({ ...setup, nodesBytes: Buffer.from('{}') })).toThrow('digest mismatch');
  setup.manifest.recipes.candidate.parts.captioner = 'encoder';
  expect(() => checkRecipes(setup)).toThrow('must be distinct');
  setup.manifest.components.encoder.file = 'text_encoders/../weights.safetensors';
  expect(() => checkRecipes(setup)).toThrow('Invalid component');
});

test('reports missing nodes and rejects unsupported choices and malformed schemas without cascading link errors', () => {
  const graph = candidateGraph(profile, request, ['one'], 'edit');
  const nodes = catalogue();
  delete nodes.ReferenceMultiLatent;
  nodes.CLIPLoader.input.required.type = combo('other');
  nodes.TextGenerateV2.input.required.sampling_mode[1].options = {};
  nodes.TextGenerateV2.input.required.prompt = ['STRING', null];
  nodes.SaveImage.output_node = false;
  expect(graphIssues(graph, nodes)).toEqual(expect.arrayContaining(['ReferenceMultiLatent: node schema missing',
    'CLIPLoader.type: unsupported option', 'TextGenerateV2.sampling_mode: unsupported variant',
    'TextGenerateV2.prompt: invalid input schema', 'SaveImage: not an output node']));
});

test('rejects invalid list numbering, missing fields, invalid constants, unknown inputs and links', () => {
  const graph = candidateGraph(profile, request, ['one'], 'edit');
  const inputs = graph.references.inputs;
  delete inputs['images.image0'];
  inputs['images.image1'] = ['clip', 0];
  inputs['resolution.megapixels'] = 50;
  graph.caption.inputs.stale = 'value';
  graph.sample.inputs.model = ['bad', 1];
  delete graph.sample.inputs.cfg;
  expect(graphIssues(graph, catalogue())).toEqual(['KSampler.cfg: missing required input', 'KSampler.model: invalid link',
    'ReferenceMultiLatent.images.image1: incompatible output', 'ReferenceMultiLatent.images: unexpected list input or order',
    'ReferenceMultiLatent.resolution.megapixels: invalid numeric value', 'TextGenerateV2.stale: input absent from schema']);
});
