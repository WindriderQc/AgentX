#!/usr/bin/env node
'use strict';

// Decides whether a CI job has work to do for the files a pull request changes.
// Required check names stay stable: an out-of-scope job still reports, it just
// skips its expensive steps.

const { execFileSync } = require('node:child_process');
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const SERVICES = ['core', 'benchmark', 'rag', 'data'];

// Strict first lane: internal Python helpers with no JS/runtime entrypoint,
// plus directly discovered dispatcher tests. Other coding sources (including
// protocol, runner, manifest, shared profile and bridge changes) retain the
// broad Core path. Add a helper here only after checking its consumers.
const CODING_PYTHON_HELPERS = new Set([
  'integrations/coding/coding_verification.py',
  'integrations/coding/coding_deadline.py'
]);

function isCodingPython(file) {
  return CODING_PYTHON_HELPERS.has(file) || /^integrations\/coding\/tests\/test_[a-zA-Z0-9_]+\.py$/.test(file);
}

const COMPOSE_PATTERNS = [
  /(^|\/)Dockerfile[^/]*$/,
  /^docker-compose[^/]*\.ya?ml$/,
  /^config\//,
  /^agentx$/,
  /^scripts\//,
  /^integrations\/operations\//,
  /(^|\/)package(-lock)?\.json$/,
  /^\.github\//
];

// Benchmark and RAG images copy some Core views and browser assets and serve
// them at runtime. Each Dockerfile's `COPY core/...` lines are the one list of
// those sources, so a change to one of them also tests that service.
const CORE_ASSET_DOCKERFILES = {
  benchmark: 'docker/benchmark.Dockerfile',
  rag: 'docker/rag.Dockerfile'
};

function coreAssetSources(dockerfile) {
  const absolute = path.join(__dirname, '..', dockerfile);
  if (!existsSync(absolute)) return [];
  return readFileSync(absolute, 'utf8').split('\n').flatMap(line => {
    const tokens = line.trim().split(/\s+/);
    if (tokens[0] !== 'COPY') return [];
    const sources = tokens.slice(1, -1).filter(token => !token.startsWith('--'));
    return sources.filter(source => source.startsWith('core/')).map(source => source.replace(/\/+$/, ''));
  });
}

const CORE_ASSET_CONSUMERS = Object.entries(CORE_ASSET_DOCKERFILES)
  .map(([service, dockerfile]) => ({ service, sources: coreAssetSources(dockerfile) }));

function coreAssetConsumers(file) {
  return CORE_ASSET_CONSUMERS
    .filter(({ sources }) => sources.some(source => file === source || file.startsWith(`${source}/`)))
    .map(({ service }) => service);
}

function isDocumentation(file) {
  // Core distributes the operator references and consumes the ArtX prompt.
  if (file.startsWith('skills/agentx/') || file.startsWith('config/obsidian-vault/Templates/')) return false;
  return file.endsWith('.md') || file.startsWith('docs/');
}

function ownerService(file) {
  const top = file.split('/')[0];
  if (SERVICES.includes(top)) return top;
  if (top === 'integrations' || top === 'skills') return 'core';
  return null;
}

// Returns the service scope and strict coding-only lane for changed paths.
function scope(files) {
  const services = new Set();
  let compose = false;
  const productFiles = files.filter(file => !isDocumentation(file));
  const codingOnly = productFiles.length > 0 && productFiles.every(isCodingPython);
  for (const file of productFiles) {
    if (COMPOSE_PATTERNS.some(pattern => pattern.test(file))) compose = true;
    const service = ownerService(file);
    if (service) {
      services.add(service);
      const consumers = service === 'core' ? coreAssetConsumers(file) : [];
      consumers.forEach(name => services.add(name));
      if (consumers.length) compose = true;
    } else {
      // Shared code, root tooling and anything unclassified: run everything.
      SERVICES.forEach(name => services.add(name));
      compose = true;
    }
  }
  return { services, compose, codingOnly };
}

function changedFiles(base) {
  const output = execFileSync('git', ['diff', '--name-only', '--no-renames', base, 'HEAD'], { encoding: 'utf8' });
  return output.split('\n').map(line => line.trim()).filter(Boolean);
}

function runsJob(job, result, workflowJob) {
  // Restrict only the two known expensive Core jobs, not any future/unknown
  // Core check. Mixed changes and unknown coding files follow the normal scope.
  if (job === 'core' && result.codingOnly && ['core-jest', 'core-surfaces'].includes(workflowJob)) return false;
  // The Core integration job crosses Data's real HTTP preparation boundary.
  // A Data-only change leaves the independent Core shards out of scope.
  if (job === 'core' && workflowJob === 'core-surfaces' && result.services.has('data')) return true;
  return job === 'compose' ? result.compose : result.services.has(job);
}

function main() {
  const job = process.env.CI_SCOPE_JOB;
  const base = process.env.CI_SCOPE_BASE;
  let run = true;
  let codingOnly = false;
  let reason = 'no pull request base: full run';
  if (base) {
    const files = changedFiles(base);
    const result = scope(files);
    run = runsJob(job, result, process.env.GITHUB_JOB);
    codingOnly = result.codingOnly;
    reason = `${files.length} changed file(s); in scope: ${run}`;
  }
  console.log(`[ci-scope] ${job}: ${reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\ncoding_only=${codingOnly}\n`);
}

if (require.main === module) main();

module.exports = { scope, runsJob, CORE_ASSET_CONSUMERS };
