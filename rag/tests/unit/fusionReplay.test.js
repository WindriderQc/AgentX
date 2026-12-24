'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { resolve } = require('node:path');
const { reciprocalRankFusion } = require('../../src/services/ragStoreUtils');
const { RagStore } = require('../../src/services/ragStore');
const { keywordSearch } = require('../../src/services/keywordSearch');
const { controlResult, resultText, validateResult } = require('../../../shared/experimentResult');
const { fixture, rank, runControl, measure } = require('../../src/evaluation/fusionReplay');

jest.mock('../../src/services/keywordSearch', () => ({ keywordSearch: jest.fn() }));
jest.mock('../../config/logger', () => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() }));

const command = resolve(__dirname, '../../scripts/evaluate-fusion.js');

test('the hybrid control rejects a higher MRR that drops a critical chunk', () => {
  const report = runControl();
  expect(report.cases.map(row => [row.id, row.inPool, row.baselineRank, row.candidateRank])).toEqual([
    ['A', true, 4, 1], ['B', true, 3, null], ['C', true, 1, 1], ['D', false, null, null]
  ]);
  expect(report.baseline).toEqual({ k: 60, mrr5: (1 / 4 + 1 / 3 + 1) / 4, hits3: 2, hits5: 3 });
  expect(report.candidate).toEqual({ k: 5, mrr5: 0.5, hits3: 2, hits5: 2 });
  expect(report).toMatchObject({
    total: 4, verdict: 'reject', criticalLosses: ['B'], reasons: ['critical_loss', 'coverage_loss']
  });
  expect(report).toStrictEqual(controlResult());
  expect(runControl()).toStrictEqual(report);
});

test('actual RagStore.search uses the same default, order, original scores and provenance', async () => {
  for (const row of fixture()) {
    const before = JSON.stringify(row);
    const embedBatch = jest.fn(async () => [[0, 1]]);
    const searchSimilar = jest.fn(async () => row.semantic);
    const store = new RagStore({ vectorStore: { searchSimilar }, embeddingsService: { embedBatch } });
    keywordSearch.mockResolvedValueOnce(row.lexical);
    const { results, applied } = await store.search('synthetic', { hybrid: true, topK: 5, minScore: 0 });
    expect(applied).toEqual({ hybrid: true, expand: false });
    expect(searchSimilar).toHaveBeenCalledWith([0, 1], { hybrid: true, topK: 10, minScore: 0 });
    expect(keywordSearch).toHaveBeenLastCalledWith(store.vectorStore, 'synthetic',
      expect.objectContaining({ topK: 10, minScore: 0, includeHistory: false }));
    expect(results).toStrictEqual(rank(row, 60));
    expect(results).toStrictEqual(reciprocalRankFusion(row.semantic, row.lexical).slice(0, 5));
    expect(JSON.stringify(row)).toBe(before);
  }
});

test('a missing keyword channel is never scored as a working empty channel', async () => {
  const row = fixture()[2];
  expect(rank(row, 60)).toHaveLength(3);
  const store = new RagStore({
    vectorStore: { searchSimilar: async () => row.semantic }, embeddingsService: { embedBatch: async () => [[1]] }
  });
  keywordSearch.mockRejectedValueOnce(new Error('offline test'));
  const { applied } = await store.search('synthetic', { hybrid: true });
  expect(applied.keywordSearchFailed).toBe(true);
  expect(() => rank({ ...row, ...applied }, 60)).toThrow(/channel/);
  expect(() => rank({ ...row, lexical: null }, 60)).toThrow(/channel/);
});

test('ties are stable, matching is by document and chunk, one match across channels counts twice', () => {
  const a = { score: 0.81, metadata: { documentId: 'same', chunkIndex: 0, source: 'semantic' } };
  const b = { score: 0.99, metadata: { ...a.metadata, chunkIndex: 1, source: 'lexical' } };
  const row = { semantic: [a], lexical: [b] };
  expect(rank(row, 5)).toStrictEqual([{ ...a, rrfScore: 1 / 6 }, { ...b, rrfScore: 1 / 6 }]);
  expect(rank({ semantic: [b], lexical: [a] }, 5)[0].metadata.chunkIndex).toBe(1);
  const both = { ...row, lexical: [b, { ...a, score: 0.01 }] };
  expect(rank(both, 5)[0]).toStrictEqual({ ...a, rrfScore: 1 / 6 + 1 / 7 });
  expect(() => rank({ ...row, semantic: [a, a] }, 5)).toThrow(/duplicate/);
  expect(measure([{ id: 'X', ...both, expected: b.metadata, critical: false }], 5)[0].candidateRank).toBe(2);
});

test('rejects malformed, excessive or ambiguous inputs', () => {
  const [row] = fixture();
  for (const bad of [{}, { documentId: 'x' }, { documentId: '', chunkIndex: 1 }, { documentId: 'a', chunkIndex: -1 }]) {
    expect(() => rank({ ...row, semantic: [{ metadata: bad, score: 0.9 }] }, 5)).toThrow(/chunk/);
  }
  for (const k of [0, -1, 5.1, NaN, '5', 61]) expect(() => rank(row, k)).toThrow(/constant/);
  expect(() => rank({ ...row, lexical: [...row.lexical, row.lexical[0]] }, 5)).toThrow(/channel/);
  expect(() => measure([row, row], 5)).toThrow(/duplicate/);
});

test('only the reviewed control is displayable, even if a forged result has a matching checksum', () => {
  const roundtrip = JSON.parse(JSON.stringify(runControl()));
  expect(validateResult(roundtrip)).toStrictEqual(controlResult());
  for (const tamper of [
    r => { r.contract += 'x'; }, r => { r.inputSha256 = '0'.repeat(64); },
    r => { r.evaluatorSha256 = '0'.repeat(64); }, r => { r.candidate.hits5 = 4; },
    r => { r.cases[1].critical = false; }, r => { r.cases[1].candidateRank = 3; },
    r => { r.cases.pop(); }, r => { r.cases.push(...Array(60).fill(r.cases[0])); },
    r => { r.total--; }, r => { r.candidate.mrr5 = NaN; }, r => { r.verdict = 'keep'; },
    r => { r.reasons = []; }, r => { r.criticalLosses = []; }, r => { r.cases[0].text = 'extra'; }
  ]) {
    const altered = controlResult();
    delete altered.resultSha256;
    tamper(altered);
    altered.resultSha256 = createHash('sha256').update(JSON.stringify(altered)).digest('hex');
    expect(() => validateResult(altered)).toThrow();
    expect(() => resultText(altered)).toThrow();
  }
  expect(() => validateResult({ ...roundtrip, resultSha256: '0'.repeat(64) })).toThrow();
  expect(() => validateResult(null)).toThrow();
});

test('CLI replay is byte-identical and has a complete independent text view', () => {
  const cli = flag => execFileSync(process.execPath, [command, flag], { encoding: 'utf8' });
  const first = cli('--json');
  expect(first).toBe(cli('--json'));
  expect(JSON.parse(first)).toStrictEqual(controlResult());
  expect(cli('--text').trimEnd()).toBe(resultText(controlResult()));
  expect(cli('--text')).toMatch(/B.*critique/i);
  expect(spawnSync(process.execPath, [command, '--apply']).status).toBe(2);
});

test('the grid uses distinct synthetic splits and cannot retune on a failed holdout', () => {
  const search = () => execFileSync(process.execPath, [command, '--search'], { encoding: 'utf8' });
  const raw = search();
  expect(search()).toBe(raw);
  const run = JSON.parse(raw);
  expect(run.budget).toEqual({ explorationLimit: 6, explored: 6, validationLimit: 1, validated: 1 });
  expect(run.exploration.trials.map(t => t.candidate.k)).toEqual([1, 2, 4, 5, 6, 12]);
  expect(run.exploration.trials[0].criticalLosses).toEqual(['E4']);
  expect(run.exploration.trials[4].verdict).toBe('review');
  expect(run.exploration.trials[4].candidate.mrr5).toBeCloseTo(0.8125);
  expect(run.validation.trials).toHaveLength(1);
  expect(run.validation.trials[0].candidate.k).toBe(6);
  expect(run.validation.trials[0].criticalLosses).toEqual(['V1']);
  expect(run.validation.trials[0].verdict).toBe('reject');
  expect(run.decision).toEqual({ action: 'retain', reason: 'validation', k: 60 });
  expect(run.exploration.inputSha256).not.toEqual(run.validation.inputSha256);
  expect(() => validateResult(run)).toThrow();
  expect(new Set([...controlResult().cases, ...run.exploration.trials[0].cases,
    ...run.validation.trials[0].cases].map(row => row.id)).size).toBe(10);
  expect(spawnSync(process.execPath, [command, '--search', '--apply']).status).toBe(2);
});
