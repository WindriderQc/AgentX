'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeScratchRoot, assertScratchRoot } = require('../qualification/calibrationProbes');
const { evaluateResponseContract } = require('../qualification/repoQualificationRunner');

// Only these codes and locally counted line numbers can enter a message.
// Never include Git diagnostics, a path from a candidate, or verifier output.
const advice = {
  applies: 'Applies to the original files. Still check correctness. Preserve valid context and hunk counts.',
  missing: 'No usable unified diff. Supply file headers and complete hunks.',
  truncated: 'Incomplete proposal. Write a complete, concise diff from the original files.',
  scope: 'Edit only the listed editable files. Use ordinary text hunks.',
  hunk_counts: 'The hunk counts are wrong. Count context on both sides, removals only on the old side and additions only on the new side.',
  context: 'The original lines did not match. Copy exact context, indentation and removed lines from the original files.',
  malformed: 'Invalid diff. Use --- a/path and +++ b/path, complete @@ ranges and a space, minus or plus on every body line.'
};

function check(root, diff, strip, recount, statsOnly = false) {
  const args = ['apply', '--numstat', '-z', '--whitespace=nowarn', '-p' + strip];
  if (!statsOnly) args.push('--check');
  if (recount) args.push('--recount');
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

function recountHint(diff) {
  const hints = [];
  let hunk = 0, old = 0, added = 0;
  function finish() {
    if (hunk && hints.length < 4) hints.push('Hunk ' + hunk + ' has ' + old + ' old and ' + added + ' new lines.');
  }
  const lines = diff.split('\n');
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('@@ ')) {
      finish();
      hunk++;
      old = added = 0;
    } else if (hunk) {
      if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) continue;
      if (line.startsWith('+++ ') && lines[i - 1]?.startsWith('--- ')) continue;
      if (line === '' && i < lines.length - 1) { old++; added++; }
      if (/^[ -]/.test(line)) old++;
      if (/^[ +]/.test(line)) added++;
    }
  }
  finish();
  return hints.join(' ');
}

// Check the exact extracted diff on a fresh copy of the editable prompt files.
// There is no working checkout, hidden fixture, patch write or test process.
function makePatchValidator(editable, strip = 1) {
  const allowed = new Set(editable.map(file => file.path));
  return ({ answer, truncated }) => {
    if (truncated) return { status: 'truncated' };
    const contract = evaluateResponseContract({ content: answer });
    if (!contract.ok) return { status: 'missing' };
    const { diff } = contract;
    if (/^(?:(?:new file mode|new mode) 120000|(?:rename|copy) (?:from|to) |GIT binary patch)/m.test(diff)) {
      return { status: 'scope' };
    }
    const root = assertScratchRoot(makeScratchRoot('repo-check-'));
    try {
      for (const file of editable) {
        const dest = path.resolve(root, file.path);
        if (!dest.startsWith(root + path.sep)) throw new Error('Invalid editable fixture path');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.content);
      }
      const result = check(root, diff, strip, false);
      // --recount diagnoses a bad range. Never use the relaxed diff for grading.
      const parsed = result.status ? check(root, diff, strip, true) : result;
      // Recover the path list without looking up any file outside this copy.
      const stats = parsed.status ? check(root, diff, strip, true, true) : parsed;
      if (stats.status) return { status: 'malformed' };
      const paths = stats.stdout.split('\0').filter(Boolean).map(s => s.replace(/^\d+\t\d+\t/, ''));
      if (!paths.length || paths.some(name => !allowed.has(name))) return { status: 'scope' };
      if (parsed.status) return { status: 'context' };
      if (result.status) return { status: 'hunk_counts', hint: recountHint(diff) };
      return { status: 'applies' };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function patchFeedback(turns) {
  const lines = turns.filter(turn => turn.patch).map(({ round, agentId, patch }) =>
    'Round ' + round + ' ' + agentId + ' — ' + advice[patch.status] + (patch.hint ? ' ' + patch.hint : ''));
  if (!lines.length) return '';
  return '\n\nGit applicability checks on original editable files, without tests:\n' + lines.join('\n')
    + '\nCorrect any patch errors. Return only the complete unified diff.';
}

module.exports = { makePatchValidator, patchFeedback, isPatchStatus: status => Object.hasOwn(advice, status) };
