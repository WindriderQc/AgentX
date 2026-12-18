'use strict';

// Offline replay of post-filter ranked candidates. No query, index, model or
// history is opened. Scores are retained for provenance, not used as ranks.
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { reciprocalRankFusion } = require('../services/ragStoreUtils');
const { sealControl } = require('../../../shared/experimentResult');

const sha256 = text => createHash('sha256').update(text).digest('hex');
const source = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const protocol = 'fusion-control/v1';

function fixture(rows = require('./fusionControl.json')) {
  function expand(ids, source) {
    if (typeof ids !== 'string') throw new Error('Missing synthetic channel');
    return ids === '' ? [] : ids.split(' ').map((documentId, i) => ({
      metadata: { documentId, chunkIndex: 0, source }, score: (10 - i) / 10
    }));
  }
  return rows.map(row => ({
    id: row.id, critical: row.critical,
    expected: { documentId: row.expected, chunkIndex: 0 },
    semantic: expand(row.semantic, 'semantic'), lexical: expand(row.lexical, 'lexical')
  }));
}

function key(meta) {
  if (typeof meta?.documentId !== 'string' || !meta.documentId.trim()
    || !Number.isSafeInteger(meta.chunkIndex) || meta.chunkIndex < 0) {
    throw new Error('Invalid chunk identity');
  }
  return meta.documentId + ':' + meta.chunkIndex;
}

function rank(row, k) {
  if (!Number.isSafeInteger(k) || k < 1 || k > 60) throw new Error('Invalid fusion constant');
  if (row.keywordSearchFailed) throw new Error('Keyword channel failed');
  for (const channel of [row.semantic, row.lexical]) {
    if (!Array.isArray(channel) || channel.length > 10) throw new Error('Invalid channel');
    const seen = new Set();
    for (const item of channel) {
      const id = key(item?.metadata);
      if (seen.has(id)) throw new Error('Unexpected duplicate chunk within a channel');
      if (!Number.isFinite(item.score)) throw new Error('Invalid candidate score');
      seen.add(id);
    }
  }
  return reciprocalRankFusion(row.semantic, row.lexical, k).slice(0, 5);
}

function measure(rows, k) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Missing test cases');
  const seen = new Set();
  return rows.map(row => {
    if (!row.id || seen.has(row.id)) throw new Error('Invalid or duplicate case ID');
    if (typeof row.critical !== 'boolean') throw new Error('Missing critical flag');
    seen.add(row.id);
    const expected = key(row.expected);
    const matches = item => key(item.metadata) === expected;
    const position = list => list.findIndex(matches) + 1 || null;
    const base = rank(row, 60);
    if (!isDeepStrictEqual(base, reciprocalRankFusion(row.semantic, row.lexical).slice(0, 5))) {
      throw new Error('Production fusion default changed');
    }
    return {
      id: row.id, critical: row.critical, inPool: row.semantic.some(matches) || row.lexical.some(matches),
      baselineRank: position(base), candidateRank: position(rank(row, k))
    };
  });
}

function compare(rows, k) {
  const cases = measure(rows, k);
  function metrics(k, field) {
    const hits = cases.map(row => row[field]).filter(rank => rank !== null);
    return {
      k, mrr5: hits.reduce((sum, rank) => sum + 1 / rank, 0) / cases.length,
      hits3: hits.filter(rank => rank <= 3).length, hits5: hits.length
    };
  }
  const baseline = metrics(60, 'baselineRank');
  const candidate = metrics(k, 'candidateRank');
  const criticalLosses = cases.filter(row => row.critical && row.baselineRank && !row.candidateRank).map(row => row.id);
  const reasons = [];
  if (criticalLosses.length) reasons.push('critical_loss');
  if (candidate.hits5 < baseline.hits5) reasons.push('coverage_loss');
  if (candidate.mrr5 - baseline.mrr5 < 0.03) reasons.push('insufficient_gain');
  return { total: cases.length, baseline, candidate, cases,
    verdict: reasons.length ? 'reject' : 'review', reasons, criticalLosses };
}

function runControl() {
  const inputs = fixture();
  // A release can reproduce both pins from the two source files and fixture.
  // Include the default and explicit settings even when they happen to tie.
  const inputSha256 = sha256(JSON.stringify({ protocol, k: [60, 5], topK: 5, inputs }));
  const evaluatorSha256 = sha256(JSON.stringify([source(__filename), source(require.resolve('../services/ragStoreUtils'))]));
  return sealControl({ protocol, inputSha256, evaluatorSha256, ...compare(inputs, 5) });
}

module.exports = { fixture, rank, measure, compare, runControl };
