'use strict';

// A deterministic protocol rehearsal. Only k varies. IDs and documents are
// local to each synthetic case. The four integration controls are never used
// as exploration or holdout observations. No data or parameter is persisted.
const { createHash } = require('node:crypto');
const { fixture, compare, runControl } = require('./fusionReplay');
const grid = [1, 2, 4, 5, 6, 12];
const exploration = [
  { id: 'E1', semantic: 'a b c d e f g h i j', lexical: 'r s t u v w x y j', expected: 'a', critical: false },
  { id: 'E2', semantic: 'o p q r s t m n', lexical: 'a b c d e n m', expected: 'a', critical: false },
  { id: 'E3', semantic: 'q s a p', lexical: 'l a o', expected: 'a', critical: true },
  { id: 'E4', semantic: 'a b c d e f x', lexical: 'g h i j k l x', expected: 'x', critical: true }
];
const validation = [
  { id: 'V1', semantic: 'o p u b c d f g x z', lexical: 'h i b c r v w s j z', expected: 'z', critical: true },
  { id: 'V2', semantic: 'a v d f h u t m n', lexical: 's l p k q r c b n m', expected: 'a', critical: false }
];

function evaluate(inputs, values) {
  const rows = fixture(inputs);
  const inputSha256 = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  // Production fusion on a single ordered channel preserves its original order.
  const single = drop => compare(rows.map(row => ({ ...row, [drop]: [] })), 60).baseline.mrr5;
  const singleChannelMrr5 = { semantic: single('lexical'), lexical: single('semantic') };
  const threshold = Math.max(singleChannelMrr5.semantic, singleChannelMrr5.lexical) + 0.03;
  const trials = values.map(k => {
    const trial = compare(rows, k);
    if (trial.candidate.mrr5 < threshold) {
      trial.reasons.push('insufficient_single_channel_gain');
      trial.verdict = 'reject';
    }
    return trial;
  });
  return { inputSha256, singleChannelMrr5, trials };
}

function search() {
  // Abort before exploring if the scorer or its control has drifted.
  const { evaluatorSha256, resultSha256 } = runControl();
  const first = evaluate(exploration, grid);
  const finalist = first.trials.filter(t => t.verdict === 'review')
    .sort((a, b) => b.candidate.mrr5 - a.candidate.mrr5 || b.candidate.k - a.candidate.k)[0];
  const last = finalist ? evaluate(validation, [finalist.candidate.k]) : null;
  const decision = last?.trials[0].verdict === 'review'
    ? { action: 'review', reason: 'synthetic_only', k: finalist.candidate.k }
    : { action: 'retain', reason: finalist ? 'validation' : 'exploration', k: 60 };
  return {
    protocol: 'synthetic-fusion-grid/v1', synthetic: true, evaluatorSha256, controlSha256: resultSha256,
    budget: { explorationLimit: grid.length, explored: first.trials.length, validationLimit: 1, validated: last ? 1 : 0 },
    exploration: first, validation: last, decision
  };
}

module.exports = { search };
