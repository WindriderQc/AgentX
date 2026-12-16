'use strict';

const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');
const { identity, attachRankingEvidence, rankingBreakdown } = require('../../../src/services/benchmark/rankingEvidence');
const text = loadLeaderboardTextModules();
const scope = loadBrowserModule('leaderboard-v2/ranking-view.js',
    'rankModels, selectionFor, rankingDetail, wireRankingFilters', text);
const { rankModels, selectionFor, rankingDetail } = scope;
const { comparisonRows, visibleRows, modelExportRows } = loadBrowserModule('leaderboard-v2/tested-models.js',
    'comparisonRows, visibleRows, modelExportRows', { ...text, ...scope });

const catalog = new Map([
    ['a', { category: 'math', rankingLevel: 1, level: 1, name: '<one>', inCore: true }],
    ['b', { category: 'math', rankingLevel: 1, level: 1, name: 'two' }],
    ['c', { category: 'coding', rankingLevel: 1, level: 2, name: 'three' }],
    ['d', { category: 'math', rankingLevel: 10, level: 5, name: 'four', inCore: true }]
]);
const questions = new Map([...catalog].map(([k, p], i) => [k, {
    category: p.category, level: p.level, count: i === 0 ? 3 : 1, sum: [18, 2, 10, 0][i],
    seeds: [10], minScore: 0, maxScore: 10, duration: 1000, timed: 1
}]));
function group(model, mode, score, keys = 'abcd', extra = {}) {
    const entries = new Map([...keys].map(k => [k, questions.get(k)]));
    const headline = { model, score, reasoningMode: mode, latestTimestamp: '2026-12-10', host: 'one',
        catalogProgress: { total: 4, covered: entries.size, missing: 4 - entries.size, byLevel: [
            { level: 1, total: 3, covered: keys.replace('d','').length },
            { level: 10, total: 1, covered: keys.includes('d') ? 1 : 0 }
        ], version: 'test' }, qualityCohortFingerprint: mode, ...extra };
    attachRankingEvidence([headline], new Map([[identity(headline), entries]]), catalog);
    return { model, host: headline.host, comparable: score != null, headline };
}

test('one current question counts once, including a real zero, with no raw seed data or answer', () => {
    const e = group('example', 'on', 8).headline;
    expect(selectionFor(e)).toMatchObject({ score: 8, total: 4, covered: 4, coverage: 1, focused: false });
    expect(selectionFor(e, { domain: 'math' })).toMatchObject({ score: 2.67, covered: 3, total: 3 });
    expect(selectionFor(e, { level: 'core' })).toMatchObject({ score: 3, covered: 2, total: 2 });
    expect(selectionFor(e, { level: '10' })).toMatchObject({ score: 0, covered: 1, total: 1 });
    expect(selectionFor(e, { level: '10', domain: 'coding' })).toMatchObject({ score: null, total: 0 });
    expect(JSON.stringify(e.rankingCells)).not.toMatch(/name|seed|response|prompt/);
    expect(e.rankingStability.repeated).toBe(1);
    expect(rankingDetail(e)).toContain('&lt;one&gt;');
    expect(rankingDetail(e)).not.toContain('<one>');
});

test('equal levels distinguish missing difficulty from a missing question on a populated level', () => {
    const easy = group('easy', 'on', 10, 'abc').headline;
    const broad = group('broad', 'on', 4, 'abd').headline;
    expect(selectionFor(easy).coverage).toBe(0.5);
    expect(selectionFor(broad).coverage).toBeCloseTo(5 / 6);
    expect(easy.rankingStability).toBeUndefined();
    expect(selectionFor(easy, { level: '10' })).toMatchObject({ score: null, covered: 0, total: 1 });
    expect(selectionFor(broad, { level: 'core' })).toMatchObject({ score: 3, complete: true });
});

test('a mode has its own coverage and order, partial scores never pass a complete result', () => {
    const off = [group('A', 'off', 8), group('B', 'off', 7), group('C', 'off', 10, 'abc'), group('D', 'off', 5, 'abd')];
    const on = [group('A', 'on', 1, 'abc'), group('B', 'on', 9), group('C', 'on', 8), group('D', 'on', 9)];
    const rows = comparisonRows([{ reasoningMode: 'off', groups: off }, { reasoningMode: 'on', groups: on }]);
    rankModels(rows, {});
    const order = sort => visibleRows(rows, { sort }).map(r => [r.model, r.modes[sort].selection.position]);
    expect(order('off')).toEqual([['A',1], ['B',2], ['D',undefined], ['C',undefined]]);
    expect(order('on')).toEqual([['B',1], ['D',1], ['C',3], ['A',undefined]]);
    expect(visibleRows(rows, { query: 'B', sort: 'off' })[0].modes.off.selection.position).toBe(2);
    const [a] = visibleRows(rows, { sort: 'off' });
    expect(a.modes.off.selection.covered).toBe(4);
    expect(a.modes.on.selection.covered).toBe(3);
    rankModels(rows, { level: '10' });
    expect(a.both).toBe(false);
    expect(visibleRows(rows, { both: true }).map(r => r.model).sort()).toEqual(['B','D']);
    const [head, ...values] = text.buildCsvFromGroups(modelExportRows([a])).split('\n').map(line => line.split(','));
    expect(values.map(x => x[head.indexOf('selectionCovered')])).toEqual(['1','0']);
    expect(values.map(x => x[head.indexOf('catalogCovered')])).toEqual(['4','3']);
    expect(values.map(x => x[head.indexOf('selectionScore')])).toEqual(['0.00','']);
    expect(values.map(x => x[head.indexOf('reasoningMode')])).toEqual(['off','on']);
    rankModels(rows, {});
    expect(a.both).toBe(true);
    expect(a.modes.on.selection.score).toBe(1);
});

test('one configuration, ungraded observations and cross-cohort answers cannot create positions', () => {
    const a = group('example', 'off', 8);
    const b = group('other', 'off', null);
    const rows = comparisonRows([{ reasoningMode: 'off', groups: [a,b] }]);
    rankModels(rows, {});
    expect(rows[0].modes.off.selection.position).toBeUndefined();
    const { rankingCells, rankingStability, ...other } = a.headline;
    const byEntry = new Map([[identity(other), questions]]);
    const mismatched = [{ ...other, host: 'two' }, { ...other, qualityCohortFingerprint: 'on' },
        { ...other, catalogProgress: { covered: 2 } }];
    attachRankingEvidence(mismatched, byEntry, catalog);
    expect(mismatched.every(r => !r.rankingCells && !r.rankingStability)).toBe(true);
    const bad = new Map(questions);
    bad.set('a', { ...bad.get('a'), level: 3 });
    expect(rankingBreakdown(catalog, bad)).toBeNull();
});

test('partial rows explain their ordering and filtered rows never report attempts from the whole series', () => {
    const { score } = loadBrowserModule('leaderboard-v2/tested-models.js', 'score',
        { ...text, catalogProgressHtml: () => '' });
    const [row] = comparisonRows([
        { reasoningMode: 'off', groups: [group('A', 'off', 7, 'abc')] },
        { reasoningMode: 'on', groups: [group('A', 'on', null, '', { attempts: { attempts: 11, evaluated: 11 } })] }
    ]);
    rankModels([row], {});
    expect(score(row.modes.off, 'off')).toContain('Partial · 50.0% by level');
    expect(score(row.modes.on, 'on')).toContain('11/11 graded');
    rankModels([row], { level: '1' });
    expect(score(row.modes.off, 'off')).not.toContain('Partial');
    expect(score(row.modes.on, 'on')).toContain('Unranked');
    expect(score(row.modes.on, 'on')).not.toContain('11/11 graded');
});
