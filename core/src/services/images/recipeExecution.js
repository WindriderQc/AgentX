'use strict';
const crypto = require('node:crypto');
const { workflow } = require('./workflows');
const { SAMPLING } = require('./qwenTurbo');
const BUILDER = Object.freeze({ id: 'agentx.local-images.workflows', version: 1 });
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(value);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function declaredRecipe(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'version') || !token(value.id) || !token(value.version)) {
    throw new Error('Invalid image recipe declaration');
  }
  return { id: value.id, version: value.version };
}

function requestedRecipe(body) {
  if (!Object.hasOwn(body, 'recipeId') && !Object.hasOwn(body, 'recipeVersion')) return undefined;
  if (!Object.hasOwn(body, 'recipeId') || !Object.hasOwn(body, 'recipeVersion')
      || !token(body.recipeId) || !token(body.recipeVersion)) throw fail('An expected recipe requires a valid ID and version.');
  return { id: body.recipeId, version: body.recipeVersion };
}

function assertRecipe(expected, profile) {
  if (expected && (profile.recipe?.id !== expected.id || profile.recipe?.version !== expected.version)) {
    throw fail('The expected recipe no longer matches this profile. Reload the available recipes.', 409);
  }
}

function buildExecution(profile, request, references, id) {
  const graph = workflow(profile, request, references, id);
  return { version: 1, builder: { ...BUILDER, version: profile.family === 'flux3-distilled' ? 3 : profile.sampling === SAMPLING ? 2 : BUILDER.version }, graph,
    graphSha256: crypto.createHash('sha256').update(JSON.stringify(graph)).digest('hex'),
    parameters: { width: request.width, height: request.height, seed: request.seed, steps: profile.steps } };
}

function executionDetails(execution) {
  if (!execution) return undefined;
  return { version: execution.version, builder: { id: execution.builder?.id, version: execution.builder?.version },
    graphSha256: execution.graphSha256, parameters: { width: execution.parameters?.width, height: execution.parameters?.height,
      seed: execution.parameters?.seed, steps: execution.parameters?.steps } };
}

module.exports = { declaredRecipe, requestedRecipe, assertRecipe, buildExecution, executionDetails };
