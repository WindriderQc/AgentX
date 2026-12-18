'use strict';

// Core ships only this reviewed synthetic control. It cannot read a client
// path or load the RAG service. The test compares the actual replay to every
// field below, independent of data or labels supplied to the renderer.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

function seal(fields) {
  const report = { contract: 'agentx.experiment-result/v1', domain: 'rag-fusion', synthetic: true, ...fields };
  report.resultSha256 = createHash('sha256').update(JSON.stringify(report)).digest('hex');
  return report;
}

function controlResult() {
  return seal({
    protocol: 'fusion-control/v1',
    inputSha256: 'e3275da773798f7a2d255074580b7e19b5fd03868ef14e5b359432b69b37ee09',
    evaluatorSha256: 'd3d31f8106bc48af0f1ff7e7e40c19ebcafed2b1ee62d2fed0c9b6856cb60dca',
    total: 4,
    baseline: { k: 60, mrr5: (1 / 4 + 1 / 3 + 1) / 4, hits3: 2, hits5: 3 },
    candidate: { k: 5, mrr5: 0.5, hits3: 2, hits5: 2 },
    cases: [
      { id: 'A', critical: false, inPool: true, baselineRank: 4, candidateRank: 1 },
      { id: 'B', critical: true, inPool: true, baselineRank: 3, candidateRank: null },
      { id: 'C', critical: false, inPool: true, baselineRank: 1, candidateRank: 1 },
      { id: 'D', critical: false, inPool: false, baselineRank: null, candidateRank: null }
    ],
    verdict: 'reject',
    reasons: ['critical_loss', 'coverage_loss'],
    criticalLosses: ['B']
  });
}

function validateResult(value) {
  const expected = controlResult();
  if (!isDeepStrictEqual(value, expected)) throw new Error('Unverified synthetic fusion result');
  return expected;
}

// The producer also fails closed on drift. Changing the experiment requires
// reviewing the fixture, evaluator and expected observations together.
function sealControl(measurement) {
  const report = seal(measurement);
  validateResult(report);
  return report;
}

function resultText(value) {
  const { total, baseline, candidate, cases, criticalLosses } = validateResult(value);
  const metric = result => 'k = ' + result.k + ' · MRR@5 ' + result.mrr5.toFixed(3).replace('.', ',')
    + ' · Top 3 ' + result.hits3 + '/' + total + ' · Top 5 ' + result.hits5 + '/' + total;
  const position = rank => rank || 'hors des cinq';
  return [
    'Contrôle synthétique de fusion · ' + total + ' cas',
    'Référence ' + metric(baseline),
    'Variante ' + metric(candidate),
    ...cases.map(row => 'Cas ' + row.id + (row.critical ? ' (critique)' : '') + ' · '
      + (row.inPool ? position(row.baselineRank) + ' → ' + position(row.candidateRank) : 'preuve absente des deux listes')),
    'Rejet de la variante. La couverture diminue et la preuve critique du cas ' + criticalLosses.join(', ') + ' disparaît du top 5.',
    'Aucun réglage actif ne change.'
  ].join('\n');
}

module.exports = { controlResult, validateResult, sealControl, resultText };
