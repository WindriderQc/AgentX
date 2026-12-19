'use strict';

const { isDeepStrictEqual } = require('node:util');

// The call order is validated against the plan. Never consider tests, draft
// quality, the strategy name, or a second seat after the first applicable one.
function fallbackSeat(calls) {
  const final = calls.at(-1);
  if (final.phase !== 'synthesis' || final.patch === 'applies') return null;
  return calls.find(c => c.phase === 'revision' && c.patch === 'applies')?.seat ?? null;
}

const originalVerdict = row => row.fallback?.original ?? row.verdict;

function preTestFailure(status) {
  if (status === 'truncated') return 'truncated';
  if (status === 'missing') return 'empty';
  if (status === 'scope') return 'scope_violation';
  return 'patch_rejected';
}

function validateSelection(row) {
  const seat = fallbackSeat(row.calls);
  if (seat === null ? row.fallback !== undefined :
    row.fallback?.seat !== seat || row.fallback.original?.pass !== false ||
    !isDeepStrictEqual(row.verdict, row.members[seat - 1].revised)) {
    throw new Error('Inconsistent revision fallback');
  }
  const grades = [...row.members.map(m => m.initial), ...row.members.map(m => m.revised), originalVerdict(row)];
  for (const [i, call] of row.calls.entries()) {
    const applies = call.patch === 'applies';
    const grade = grades[i];
    if ((applies ? !/^[0-9a-f]{64}$/.test(call.patchHash) : call.patchHash !== undefined)
      || call.truncated !== (call.patch === 'truncated')
      || typeof grade.outcome !== 'string' || grade.pass !== (grade.outcome === 'pass')
      || (!applies && grade.outcome !== preTestFailure(call.patch))) {
      throw new Error('Inconsistent edit receipt');
    }
  }
}

module.exports = { fallbackSeat, originalVerdict, validateSelection };
