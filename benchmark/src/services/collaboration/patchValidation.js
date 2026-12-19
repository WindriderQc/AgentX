'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeScratchRoot, assertScratchRoot } = require('../qualification/calibrationProbes');
const { makeCompiler, sourceLines } = require('./edits');

// Only fixed diagnostics can reach the model. Paths, Git error text and
// executable test results never contribute to feedback or selection.
const advice = {
  applies: 'Applies to the original files. Still check correctness.',
  missing: 'No replacement supplied. Provide at least one complete block.',
  truncated: 'Incomplete proposal. Write concise, complete replacement blocks.',
  scope: 'Use only exact paths from the editable file list.',
  malformed: 'Use REPLACE path first last, then plain replacement lines, then END on its own line.',
  range: 'Use valid inclusive line numbers from the original numbered file, first through last.',
  overlap: 'Each original line may belong to at most one replacement block.',
  unchanged: 'The result does not change the original files.',
  context: 'The generated patch did not apply to the original files.'
};

function inEditableTree(editable, fn) {
  const root = assertScratchRoot(makeScratchRoot('repo-check-'));
  try {
    for (const file of editable) {
      const dest = path.resolve(root, file.path);
      if (!dest.startsWith(root + path.sep)) throw new Error('Invalid editable fixture path');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.content);
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function gitApply(root, diff, checkOnly) {
  const args = ['apply', '-p1', '--whitespace=nowarn'];
  if (checkOnly) args.push('--check', '--numstat', '-z');
  const result = spawnSync('git', [...args, '-'], {
    cwd: root, input: diff, encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(root) }
  });
  if (result.error || result.signal || ![0, 1, 128].includes(result.status)) {
    throw new Error('Git patch validation unavailable');
  }
  return result;
}

// Only authored fixture solutions use this path. Turn the known-good change
// into the same response format as a participant, including during dry runs.
function referenceEdits(editable, solution) {
  return inEditableTree(editable, root => {
    if (gitApply(root, solution, false).status) throw new Error('Invalid reference patch');
    const blocks = [];
    for (const file of editable) {
      const updated = fs.readFileSync(path.join(root, file.path), 'utf8');
      if (updated === file.content) continue;
      blocks.push('REPLACE ' + file.path + ' 1 ' + sourceLines(file.content).length,
        ...sourceLines(updated), 'END');
    }
    return blocks.join('\n');
  });
}

function makePatchValidator(editable, strip = 1) {
  if (strip !== 1) throw new Error('Line replacements require repository-relative fixtures');
  const compile = makeCompiler(editable);
  const allowed = new Set(editable.map(file => file.path));
  return reply => {
    const patch = compile(reply);
    if (!patch.diff) return patch;
    return inEditableTree(editable, root => {
      const result = gitApply(root, patch.diff, true);
      if (result.status) return { status: 'context' };
      const names = result.stdout.split('\0').filter(Boolean).map(s => s.replace(/^\d+\t\d+\t/, ''));
      if (!names.length || names.some(name => !allowed.has(name))) return { status: 'scope' };
      return { status: 'applies', diff: patch.diff };
    });
  };
}

function patchFeedback(turns) {
  const lines = turns.filter(turn => turn.patch).map(({ round, agentId, patch }) =>
    'Round ' + round + ' ' + agentId + ' — ' + advice[patch.status]);
  if (!lines.length) return '';
  return '\n\nGit applicability checks on original editable files, without tests:\n' + lines.join('\n')
    + '\nCorrect any errors. Return only the complete REPLACE blocks against the originals.';
}

module.exports = { makePatchValidator, referenceEdits, patchFeedback,
  isPatchStatus: status => Object.hasOwn(advice, status) };
