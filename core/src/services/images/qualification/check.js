'use strict';
const { buildExecution } = require('../recipeExecution');
const { qualified } = require('../sizes');
const { graphIssues } = require('./graphCheck');
const { candidateGraph, captionInstruction, sha256 } = require('./distilled');

const folders = { diffusion: 'diffusion_models', encoder: 'text_encoders', captioner: 'text_encoders', vae: 'vae' };
const digest = /^[0-9a-f]{64}$/;
const activeFamilies = new Set(['klein', 'qwen21']);
const record = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);

function profileFor(recipe, manifest, inventory, failures) {
  const candidate = recipe.family === 'flux3-distilled';
  if (!candidate && !activeFamilies.has(recipe.family)) throw new Error('Unknown recipe family');
  const profile = { family: recipe.family, steps: recipe.steps, sampling: recipe.sampling, weightDtype: recipe.weightDtype };
  if (!Number.isInteger(recipe.steps) || recipe.steps < 1 || recipe.steps > 50) throw new Error('Invalid step count');
  for (const key of ['diffusion', 'encoder', 'vae', ...(candidate ? ['captioner'] : [])]) {
    const alias = recipe.parts?.[key];
    if (typeof alias !== 'string' || !Object.hasOwn(manifest.components, alias)) throw new Error('Missing component declaration for ' + key);
    const spec = manifest.components[alias], observed = inventory.components[alias];
    const [dir, name, ...rest] = typeof spec?.file === 'string' ? spec.file.split('/') : [];
    if (dir !== folders[key] || rest.length || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.safetensors$/.test(name)
        || !digest.test(spec.sha256) || !Number.isSafeInteger(spec.bytes) || spec.bytes < 1) throw new Error('Invalid component for ' + key);
    profile[key] = name;
    if (!observed || observed.status !== 'verified') failures.add(key + ': ' + (observed?.reason || observed?.status || 'unobserved'));
    else if (observed.file !== spec.file || observed.bytes !== spec.bytes || observed.sha256 !== spec.sha256) failures.add(key + ': identity mismatch');
  }
  if (candidate && (profile.encoder === profile.captioner ||
      manifest.components[recipe.parts.encoder].sha256 === manifest.components[recipe.parts.captioner].sha256)) {
    throw new Error('Encoder and captioner must be distinct');
  }
  return profile;
}

function checkInstallation(workshop, profile, id, workerId, failures) {
  const current = workshop?.profiles?.find(p => p.id === id);
  if (!current) return failures.add('Installed profile missing');
  for (const key of ['family', 'steps', 'sampling', 'diffusion', 'encoder', 'vae']) {
    if (current[key] !== profile[key]) failures.add('Installed profile differs: ' + key);
  }
  // Older Workshop projections only expose the loader via precision. A
  // precision inferred from a filename is never evidence for a loader cast.
  const loader = current.loaderType || (current.precision?.includes('(declared file)') ? null : current.precision);
  if ((profile.weightDtype || 'default') !== (loader || 'default')) failures.add('Installed loader differs');
  if (!qualified(current, 1024, 1024)) failures.add('Installed profile cannot render the fixture dimensions');
  const worker = workshop.workers?.find(w => w.id === workerId);
  if (!worker || (worker.profiles !== undefined && (!Array.isArray(worker.profiles) || !worker.profiles.includes(id)))) {
    failures.add('Worker not eligible for profile');
  }
}

function checkRecipes({ manifest, inventory, nodesBytes, workshop, workerId, templates = {} }) {
  if (manifest?.schema !== 'agentx.image-check.v1' || inventory?.schema !== 'agentx.image-inventory.v1'
      || !record(inventory.components) || !record(manifest.components) || !record(manifest.recipes)
      || !Object.keys(manifest.recipes).length) throw new Error('Missing inventory or recipes');
  if (typeof workerId !== 'string' || !workerId.trim()) throw new Error('Missing worker ID');
  if (sha256(nodesBytes) !== inventory.objectInfoSha256) throw new Error('Node snapshot digest mismatch');
  const nodes = JSON.parse(nodesBytes);
  if (!record(nodes)) throw new Error('Invalid node snapshot');
  const results = {};
  for (const [id, recipe] of Object.entries(manifest.recipes)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(id) || !record(recipe)) throw new Error('Invalid recipe');
    const failures = new Set();
    const profile = profileFor(recipe, manifest, inventory, failures);
    const candidate = profile.family === 'flux3-distilled';
    const version = /^(\d+)\.(\d+)\.\d+$/.exec(inventory.runtimeVersion);
    if (!version) failures.add('Runtime version unavailable');
    // Stock TextGenerateV2 first appears in 0.44. A cached schema can outlive
    // a rollback, so check the runtime independently of the input signatures.
    else if (candidate && Number(version[1]) === 0 && Number(version[2]) < 44) failures.add('Runtime predates TextGenerateV2');
    if (!candidate) {
      if (!recipe.installedProfile) throw new Error('Baseline needs an installed profile ID');
      checkInstallation(workshop, profile, recipe.installedProfile, workerId, failures);
    }
    const shapes = [];
    let builder = { id: 'agentx.image-check.distilled', version: 1 };
    for (let count = 0; count <= 2; count++) {
      const mode = count ? 'edit' : 'creation';
      const request = { prompt: 'Local shape check', width: 1024, height: 1024, seed: 1729 };
      const refs = Array.from({ length: count }, (_, i) => 'fixture-' + i + '.png');
      let graph;
      if (candidate) {
        let system;
        try { system = captionInstruction(templates[mode], manifest.templates?.[mode]); }
        catch { failures.add(mode + ': caption template missing or changed'); continue; }
        graph = candidateGraph(profile, request, refs, system);
      } else {
        ({ graph, builder } = buildExecution(profile, request, refs, 'qualification'));
      }
      const issues = graphIssues(graph, nodes);
      issues.forEach(issue => failures.add(issue));
      shapes.push({ references: count, graphSha256: sha256(JSON.stringify(graph)), inputsMatch: issues.length === 0 });
    }
    results[id] = { scope: candidate ? 'candidate' : 'installed', staticChecks: failures.size ? 'blocked' : 'passed',
      builder, shapes, problems: [...failures].sort() };
  }
  return { schema: 'agentx.image-check-result.v1', workerId, runtimeVersion: inventory.runtimeVersion,
    objectInfoSha256: inventory.objectInfoSha256, manifestSha256: sha256(JSON.stringify(manifest)),
    dispatch: false, recipes: results };
}

module.exports = { checkRecipes };
