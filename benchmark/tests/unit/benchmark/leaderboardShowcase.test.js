const fs = require('fs');
const path = require('path');
const { loadLeaderboardTextModules } = require('../../helpers/browserModule');

const { categoryProfile, categoryStrip, scoredRuns, topRuns, renderShowcase } = loadLeaderboardTextModules();

const entry = (score, covered, extra = {}) => ({
    score, confidence: 0.4, tokPerSec: 50, avgLatency: 2500, successRate: 100, testCount: covered,
    catalogProgress: { covered, total: 100, missing: 100 - covered },
    categoryScores: { coding: score, reasoning: score - 1, math: null }, ...extra
});
const row = (model, modes, host = 'east') => ({
    identity: JSON.stringify([model, host]), model, host,
    modes: Object.fromEntries(Object.entries(modes).map(([mode, value]) => [mode, value && {
        scored: { entry: value.entry || value }, selection: value.selection || null
    }]))
});
const page = () => {
    const part = () => ({ dataset: {}, innerHTML: '', hidden: true, querySelectorAll: () => [], querySelector: () => null });
    const parts = { '#lb-tops': part(), '#lb-charts': part() };
    return { parts, querySelector: selector => parts[selector] };
};

test('places one run per model by score and keeps short runs off the podium', () => {
    const rows = [
        row('one-question', { off: entry(10, 1) }),
        row('both', { off: entry(7, 95), on: entry(9, 95) }),
        row('better-off', { off: entry(8, 100), on: entry(9.9, 40) }),
        row('third', { off: entry(6, 90) })
    ];
    const placed = topRuns(scoredRuns(rows, ['off', 'on']));
    expect(placed.map(run => [run.place, run.model, run.mode])).toEqual([
        [1, 'both', 'on'], [2, 'better-off', 'off'], [3, 'third', 'off']
    ]);
});

test('equal displayed scores share a place and hosts stay separate', () => {
    const rows = [row('same', { on: entry(8.001, 95) }, 'east'), row('same', { on: entry(8.004, 99) }, 'west'), row('next', { on: entry(7, 99) })];
    expect(topRuns(scoredRuns(rows, ['on'])).map(run => [run.place, run.host])).toEqual([[1, 'west'], [1, 'east'], [3, 'east']]);
});

test('a focused selection uses its own score, coverage and question means, without the overall margin', () => {
    const rankingCells = [
        { category: 'coding', level: 1, covered: 2, total: 2, sum: 18, coreCovered: 1, coreTotal: 1, coreSum: 10 },
        { category: 'coding', level: 2, covered: 2, total: 2, sum: 8, coreCovered: 0, coreTotal: 0, coreSum: 0 }
    ];
    const measured = entry(9, 100, { rankingCells });
    const selection = { focused: true, score: 4, covered: 2, total: 2 };
    const [run] = scoredRuns([row('m', { off: { entry: measured, selection } })], ['off'], { level: '2' });
    expect(run).toMatchObject({ score: 4, share: 1, margin: null, eligible: true });
    expect(run.profile.coding).toBe(4);
    expect(run.profile.reasoning).toBeNull();
    expect(categoryProfile(measured, { level: 'core' }).coding).toBe(10);
    expect(categoryProfile(measured, { domain: 'coding' }).coding).toBe(6.5);
    expect(categoryProfile(measured).coding).toBe(9);

    const missing = { focused: true, score: 9, covered: 2, total: 2, missingDomains: ['math'] };
    expect(scoredRuns([row('m', { off: { entry: measured, selection: missing } })], ['off'], { domain: 'brain' })[0].eligible).toBe(false);
});

test('draws the podium, the open place, the map and the speed chart without claiming a winner', () => {
    const main = page();
    const rows = [row('<b>top</b>', { on: entry(9.2, 98) }), row('second', { off: entry(8, 95) }), row('unfinished', { on: entry(9.9, 42) })];
    renderShowcase(main, rows, {}, ['off', 'on']);
    const tops = main.parts['#lb-tops'].innerHTML;
    expect(main.parts['#lb-tops'].hidden).toBe(false);
    expect(tops.match(/class="r-pod /g)).toHaveLength(3);
    expect(tops).toContain('&lt;b&gt;top&lt;/b&gt;');
    expect(tops).not.toContain('<b>top</b>');
    expect(tops).toContain('3rd place open');
    expect(tops).toContain('42% of the questions graded');
    expect(tops).toContain('not a proven lead');
    expect(tops).not.toMatch(/champion|winner/i);
    expect(tops).toContain('data-top-mode="best" aria-pressed="true"');

    const charts = main.parts['#lb-charts'].innerHTML;
    expect(charts).toContain('Category map');
    expect(charts).toContain('Performance');
    expect(charts).not.toContain('unfinished');
    expect(charts).toContain('title="Not tested"');
    expect(charts.match(/hm h\d+ best/g)).toHaveLength(2);
});

test('redraws only when the scope changes and stays hidden without a score', () => {
    const main = page();
    const state = { query: '' };
    const rows = [row('a', { off: entry(8, 95) })];
    renderShowcase(main, rows, state, ['off', 'on']);
    main.parts['#lb-tops'].innerHTML = 'kept';
    state.query = 'typing';
    renderShowcase(main, rows, state, ['off', 'on']);
    expect(main.parts['#lb-tops'].innerHTML).toBe('kept');
    state.topMode = 'off';
    renderShowcase(main, rows, state, ['off', 'on']);
    expect(main.parts['#lb-tops'].innerHTML).toContain('1st');

    const empty = page();
    renderShowcase(empty, [], {}, ['off', 'on']);
    expect(empty.parts['#lb-tops'].hidden).toBe(true);
    expect(empty.parts['#lb-charts'].hidden).toBe(true);
});

test('choosing a podium mode tells the table, even when that mode is already shown', () => {
    const main = page();
    const clicks = {};
    main.parts['#lb-tops'].querySelectorAll = () => ['best', 'off', 'on'].map(mode => ({
        dataset: { topMode: mode }, addEventListener: (type, run) => { clicks[mode] = run; }
    }));
    const state = {};
    const asked = [];
    renderShowcase(main, [row('a', { off: entry(8, 95), on: entry(9, 95) })], state, ['off', 'on'], '', mode => asked.push(mode));
    clicks.on();
    clicks.best();
    clicks.best();
    expect(asked).toEqual(['on', 'best', 'best']);
    expect(state.topMode).toBe('best');
});

test('names every category in the row profile, including the untested ones', () => {
    const html = categoryStrip(entry(8, 95));
    expect(html).toContain('Coding 8.0');
    expect(html).toContain('Math not tested');
    expect(categoryStrip({ categoryScores: {} })).toBe('');
});

test('the Models view puts the podium above the table and the charts below it', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../public/js/leaderboard-v2/index.js'), 'utf8');
    const order = ['id="lb-tops"', 'id="tested-models"', 'id="lb-charts"', 'id="leaderboard-cohort-overview"'].map(id => source.indexOf(id));
    expect(order.every(position => position > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The table opens in the podium's order.
    expect(source).toMatch(/const tableState = \{ sort: 'best',[^}]*topMode: 'best' \}/);
});
