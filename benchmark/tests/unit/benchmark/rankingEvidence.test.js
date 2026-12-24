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

test('a mode has its own coverage and order, a short run never passes one that can take a place', () => {
    const off = [group('A', 'off', 8), group('B', 'off', 7), group('C', 'off', 10, 'abc'), group('D', 'off', 5, 'abd')];
    const on = [group('A', 'on', 1, 'abc'), group('B', 'on', 9), group('C', 'on', 8), group('D', 'on', 9)];
    const rows = comparisonRows([{ reasoningMode: 'off', groups: off }, { reasoningMode: 'on', groups: on }]);
    rankModels(rows, {});
    const order = sort => visibleRows(rows, { sort }).map(r => [r.model, r.modes[sort].selection.status]);
    expect(order('off')).toEqual([['A','Protocol unknown'], ['B','Protocol unknown'], ['C',undefined], ['D',undefined]]);
    expect(order('on')).toEqual([['B','Protocol unknown'], ['D','Protocol unknown'], ['C','Protocol unknown'], ['A',undefined]]);
    expect(visibleRows(rows, { query: 'B', sort: 'off' })[0].modes.off.selection.status).toBe('Protocol unknown');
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

function duel() {
    const groups = [group('A', 'off', 7.22), group('B', 'off', 7.12)];
    for (const { headline } of groups) {
        headline.verdict = { authoritative: true, scorerVersion: '1.0' };
        headline.judgeModels = ['judge'];
        headline.executionBudget = { output: 8192, context: 32768 };
        headline.rankingStability.panel = { additional: 0, unknown: 0, questions: [{ seeds: 3 }] };
    }
    groups[1].headline.pairedComparison = {
        sameSeries: true, reference: { model: 'A', host: 'one', cohort: 'off' },
        low: -0.2, high: -0.01, gap: -0.1, prompts: 4, unresolved: false
    };
    return comparisonRows([{ reasoningMode: 'off', groups }]);
}

test.each([
    ['Different test settings', e => { e.executionBudget.output = 32000; }],
    ['Different test settings', e => { e.executionBudget.context = 65536; }],
    ['Different test settings', e => { e.qualityCohortFingerprint = 'other'; }],
    ['Check scorer and judges', e => { e.verdict.scorerVersion = '2.0'; }],
    ['Check scorer and judges', e => { e.judgeModels = ['other']; }],
    ['Provisional grading', e => { e.verdict.authoritative = false; }],
    ['No clear lead', e => { e.pairedComparison.high = 0; }],
    ['No clear lead', e => { e.pairedComparison.unresolved = true; }],
    ['Needs matched prompts', e => { e.pairedComparison.prompts = 3; }],
    ['Needs matched prompts', e => { e.pairedComparison.reference.host = 'other'; }],
    ['Needs matched prompts', e => { delete e.pairedComparison; }],
    ['Repeat panel pending', e => { e.rankingStability.panel.questions[0].seeds = 1; }]
])('withholds a lead and explains %s', (status, change) => {
    const rows = duel();
    change(rows[1].modes.off.scored.entry);
    rankModels(rows, {});
    expect(rows.map(r => r.modes.off.selection.status)).toEqual([status, status]);
    const csv = text.buildCsvFromGroups(modelExportRows(rows));
    expect(csv).toContain('comparisonStatus');
    expect(csv).toContain(status);
});

test('paired evidence never transfers to a focused score or an incomplete opponent', () => {
    const rows = duel();
    rankModels(rows, {});
    expect(rows.map(r => r.modes.off.selection.status)).toEqual(['Paired lead', 'Behind leader']);
    rankModels(rows, { domain: 'math' });
    expect(rows[0].modes.off.selection.status).toBe('Descriptive subset');
    rows[1].modes.off.scored.entry.rankingCells[0].covered = 0;
    rankModels(rows, {});
    expect(rows[0].modes.off.selection.status).toBe('No complete peer');
});

test('role samples count each question once and report missing domains', () => {
    const entry = { rankingCells: ['coding','agent','reasoning','math','instruction','translation','creative']
        .map((category, i) => ({ category, level: 1, total: 1, covered: 1, sum: i })) };
    expect(selectionFor(entry, { domain: 'brain' })).toMatchObject({ score: 1.5, total: 4, complete: true });
    expect(selectionFor(entry, { domain: 'assistant' })).toMatchObject({ score: 4.5, total: 2 });
    expect(selectionFor(entry, { domain: 'development' })).toMatchObject({ score: 0.5, total: 2 });
    entry.rankingCells.shift();
    expect(selectionFor(entry, { domain: 'brain' })).toMatchObject({ complete: false, missingDomains: ['coding'] });
});

test('model table shows the reason instead of an ordinal and registers the role filters', () => {
    const { score } = loadBrowserModule('leaderboard-v2/tested-models.js', 'score',
        { ...text, catalogProgressHtml: () => '' });
    const rows = duel();
    rows[1].modes.off.scored.entry.executionBudget.output = 32000;
    rankModels(rows, {});
    const html = score(rows[0].modes.off, 'off');
    expect(html).toContain('Different test settings');
    expect(html).not.toContain('#1');
    const controls = {};
    const main = { querySelector: key => controls[key] ||= { addEventListener() {} } };
    expect(scope.wireRankingFilters(main, rows, {}, () => {})).toBe(true);
    expect(controls['[data-lb-domain]'].innerHTML).toContain('Coding Team');
});
