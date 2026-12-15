'use strict';
// Offline only. Never import the live worker client, submit a prompt or start ComfyUI.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { checkRecipes } = require('../src/services/images/qualification/check');

function main(args) {
  if (args.length !== 6) throw new Error('Usage: node check-image-recipes.js MANIFEST INVENTORY OBJECT_INFO WORKSHOP WORKER_ID TEMPLATE_DIR');
  const [plan, report, nodes, view, workerId, folder] = args;
  const load = path => JSON.parse(readFileSync(path, 'utf8'));
  const templates = {};
  for (const mode of ['creation', 'edit']) {
    try { templates[mode] = readFileSync(join(folder, mode + '.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const result = checkRecipes({ manifest: load(plan), inventory: load(report), nodesBytes: readFileSync(nodes),
    workshop: load(view), workerId, templates });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (Object.values(result.recipes).some(r => r.staticChecks === 'blocked')) process.exitCode = 2;
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid JSON input' : error.message);
  process.exitCode = 1;
}
