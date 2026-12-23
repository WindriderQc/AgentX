'use strict';

const { isDeepStrictEqual } = require('node:util');

// The call order is checked against the plan. The selector receives only
// applicability and optional public test bits, never combined verdicts.
function fallbackSeat(calls, checks) {
  const final = calls.at(-1);
  if (final.phase !== 'synthesis') return null;
  const needsPublicPass = final.patch === 'applies';
  if (needsPublicPass && checks?.synthesis !== false) return null;
  return calls.find(c => c.phase === 'revision' && c.patch === 'applies' &&
    (!needsPublicPass || checks.revisions[c.seat - 1] === true))?.seat ?? null;
}

// Only the isolated public bit and applicability may affect dispatch.
// Seat order is fixed, including when a later answer passes more tests.
function prioritySeat(plan, calls, publicPasses) {
  if (!plan.revisionPriority) return null;
  return calls.find(c => c.phase === 'revision' && c.patch === 'applies'
    && publicPasses[c.seat - 1] === true)?.seat ?? null;
}

function selectRevision(plan, calls, members, original) {
  if (!plan.fallback) return null;
  const checks = plan.publicFallback && {
    synthesis: original.publicPass,
    revisions: members.map(m => m.revised.publicPass)
  };
  return fallbackSeat(calls, checks);
}

const originalVerdict = row => row.fallback?.original ?? row.verdict;

function preTestFailure(status) {
  if (status === 'truncated') return 'truncated';
  if (status === 'missing') return 'empty';
  if (status === 'scope') return 'scope_violation';
  return 'patch_rejected';
}

// Cross-check the isolated public signal against the recorded stage of
// failure. Early rejections never ran the public test.
function validPublicResult(grade) {
  switch (grade.outcome) {
    case 'pass':
    case 'hidden_failed':
    case 'regression_failed': return grade.publicPass === true;
    case 'public_failed': return grade.publicPass === false;
    case 'patch_rejected':
    case 'scope_violation': return grade.publicPass === undefined;
    default: return false;
  }
}

function validateSelection(plan, row) {
  const direct = prioritySeat(plan, row.calls, row.members.map(m => m.revised.publicPass));
  if (direct === null ? row.directSeat !== undefined :
    row.directSeat !== direct || row.calls.at(-1).phase !== 'revision' ||
    !isDeepStrictEqual(row.verdict, row.members[direct - 1].revised)) {
    throw new Error('Inconsistent priority revision');
  }
  const seat = selectRevision(plan, row.calls, row.members, originalVerdict(row));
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
      || (!applies && grade.outcome !== preTestFailure(call.patch))
      || ((plan.publicFallback || plan.revisionPriority) && (applies ? !validPublicResult(grade) : grade.publicPass !== undefined))) {
      throw new Error('Inconsistent edit receipt');
    }
  }
}

module.exports = { prioritySeat, fallbackSeat, selectRevision, originalVerdict, validateSelection };
