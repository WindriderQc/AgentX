const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');

const { renderTestedModels, testedModelRows, comparisonRows, visibleRows, modelExportRows } = loadBrowserModule('leaderboard-v2/tested-models.js',
    'renderTestedModels, testedModelRows, comparisonRows, visibleRows, modelExportRows', loadLeaderboardTextModules());

const group = (name, host, score, date, extra = {}) => ({
    key: JSON.stringify([date, name, host]), model: name, host, comparable: score !== null,
    headline: { score, latestTimestamp: date, testCount: 1, ...extra }
});

test('shows every model and host once and uses the newest eligible score, including zero', () => {
    const recent = { key: 'new', groups: [
        group('A', 'east', 0, '2026-12-01'), group('B', 'west', null, '2026-12-02'),
        group('A', 'west', 5, '2026-12-02')
    ] };
    const older = { key: 'old', groups: [group('A', 'east', 9, '2026-10-01'), group('B', 'west', 8, '2026-10-01')] };
    const rows = testedModelRows([recent, older]);
    expect(rows.map(row => [row.model, row.host, row.scored.entry.score, row.scored.seriesKey])).toEqual([
        ['B', 'west', 8, 'old'], ['A', 'west', 5, 'new'], ['A', 'east', 0, 'new']
    ]);
    expect(rows[0].seriesCount).toBe(2);
});

test('numeric revision provenance belongs only to the revised measurement', () => {
    const text = loadLeaderboardTextModules();
    const { toBoardGroup } = loadBrowserModule('leaderboard-v2/view-model.js', 'toBoardGroup', text);
    const source = structuredClone(require('../../fixtures/leaderboard-grouped.json').generalistRes.data.groups[0]);
    source.headline.numericScoreRevisions = { '2.24.0': 2 };
    source.history = [{ ...source.headline, numericScoreRevisions: null }];
    const group = toBoardGroup(source);
    const message = '2 numeric grades revised with v2.24.0';
    expect(text.provenanceHtml(group.headline)).toContain(message);
    expect(text.historyHtml(group)).not.toContain('numeric grade');
    const mount = {};
    renderTestedModels(mount, [{ key: 'first', groups: [group] }]);
    expect(mount.innerHTML).toContain(message);
    group.history[0].numericScoreRevisions = { '2.24.0': 1 };
    expect(text.historyHtml(group)).toContain('1 numeric grade revised with v2.24.0');
});

test('the all-model index flags the scored series when the candidate judged its answers', () => {
    const mount = {};
    const row = group('Candidate', 'east', 8, '2026-12-01', {
        verdict: { authoritative: false, authorityReasons: ['self_judged'] }
    });
    renderTestedModels(mount, [{ key: 'judged', groups: [row] }]);
    expect(mount.innerHTML).toContain('provisional · Self-judged score');
    expect(mount.innerHTML).toContain('<strong>8.00</strong>');
});

test('an unscored or withheld observation stays visible with no zero or rank', () => {
    const mount = {};
    const failed = group('<attempt>', 'archived & offline', null, '2026-12-02', { filterReason: 'no_score' });
    const withheld = group('withheld', 'west', 0, '2026-12-02', { filtered: true });
    renderTestedModels(mount, [{ key: 'unidentified', groups: [failed, withheld] }]);
    expect(mount.hidden).toBe(false);
    expect(mount.innerHTML).toContain('&lt;attempt&gt;');
    expect(mount.innerHTML).toContain('archived &amp; offline');
    expect(mount.innerHTML).toContain('href="#cb-series-unidentified"');
    expect(mount.innerHTML.match(/<strong>—<\/strong>/g)).toHaveLength(2);
    expect(mount.innerHTML).not.toMatch(/#1|0\.00/);
});

test.each([[undefined, '1'], [false, '0']])('sends the archive selection to the all-series endpoint', (includeUnavailable, expected) => {
    const { fetchGeneralistLeaderboard } = loadBrowserModule('leaderboard-v2/api.js', 'fetchGeneralistLeaderboard',
        { URLSearchParams, apiFetch: url => new URL(url, 'http://test.invalid') });
    const request = fetchGeneralistLeaderboard('quality', 'all', 'all', includeUnavailable);
    expect(request.searchParams.get('series')).toBe('all');
    expect(request.searchParams.get('includeUnavailableModels')).toBe(expected);
});

test('retains an independent index entry and CSV mode per reasoning setting', () => {
    const text = loadLeaderboardTextModules();
    const view = loadBrowserModule('leaderboard-v2/view-model.js', 'groupsFromResponse', text);
    const { comparisonSeries } = loadBrowserModule('leaderboard-v2/comparison-series.js',
        'comparisonSeries', { ...text, ...view });
    const fixture = require('../../fixtures/leaderboard-grouped.json');
    const sources = ['on', 'off', 'mixed', 'unknown'].map((reasoningMode, i) => {
        const row = structuredClone(fixture.generalistRes.data.groups[0]);
        row.headline.reasoningMode = reasoningMode;
        row.headline.generalistScore = 50 + i;
        row.history = [{ ...row.headline }];
        return { qualityCohortFingerprint: 'same-roster', reasoningMode, groups: [row] };
    });
    const series = comparisonSeries({ series: sources }, {});
    expect(new Set(series.map(s => s.key)).size).toBe(4);
    expect(new Set(series.map(s => s.groups[0].key)).size).toBe(4);
    expect(testedModelRows(series).map(r => [r.mode, r.scored.entry.score])).toEqual([
        ['on', 5], ['off', 5.1], ['mixed', 5.2], ['unknown', 5.3]
    ]);
    const mount = {};
    renderTestedModels(mount, series);
    expect(mount.innerHTML.match(/<table>/g)).toHaveLength(1);
    expect(mount.innerHTML.match(/<tr class="lb-row">/g)).toHaveLength(1);
    expect(mount.innerHTML).toContain('Mixed 5.20');
    expect(mount.innerHTML).toContain('Unknown 5.30');
    expect(mount.innerHTML).toContain('Reasoning on');
    expect(mount.innerHTML).toContain('Reasoning off');
    expect(mount.innerHTML).toContain('Mixed reasoning');
    expect(mount.innerHTML).toContain('Unknown reasoning mode');
    const csv = text.buildCsvFromGroups(series.map(s => ({ ...s.groups[0], withinSeries: true })));
    const [header, ...rows] = csv.split('\n');
    expect(header).toContain('reasoningMode');
    expect(rows.map(r => r.split(',').at(-2))).toEqual(['on', 'on', 'off', 'off', 'mixed', 'mixed', 'unknown', 'unknown']);
});

test('requests only the selected reasoning ranking alongside difficulty and availability', () => {
    const { fetchGeneralistLeaderboard } = loadBrowserModule('leaderboard-v2/api.js', 'fetchGeneralistLeaderboard',
        { URLSearchParams, apiFetch: url => new URL(url, 'http://test.invalid') });
    const request = fetchGeneralistLeaderboard('quality', 'current', 'advanced', true, true, 'on');
    expect(Object.fromEntries(request.searchParams)).toMatchObject({
        reasoningMode: 'on', series: 'all', challengeScope: 'advanced', includeUnavailableModels: '1'
    });
});

test('columns pair only by model and raw host, independently choosing the latest eligible series', () => {
    const a = group('A', 'https://one.invalid', 0, '2026-11-26');
    const b = group('A', 'https://one.invalid', 8, '2026-11-25');
    const c = group('A', 'https://two.invalid', 7, '2026-12-04');
    const unscored = group('A', 'https://two.invalid', 0, '2026-12-05', { filtered: true });
    for (const g of [a, b, c, unscored]) g.hostName = 'Shared label';
    const data = [
        { key: 'latest', reasoningMode: 'off', groups: [a, unscored] },
        { key: 'other', reasoningMode: 'on', groups: [b, c] },
        { key: 'first', reasoningMode: 'off', groups: [group('A', a.host, 9, '2026-10-01')] }
    ];
    const rows = comparisonRows(data);
    expect(rows).toHaveLength(2);
    const paired = visibleRows(rows, { both: true });
    expect(paired).toHaveLength(1);
    expect(paired[0].modes.off.scored.entry.score).toBe(0);
    expect(paired[0].modes.on.scored.seriesKey).toBe('other');
    expect(visibleRows(rows, { sort: 'off', ascending: true }).map(x => x.both)).toEqual([true, false]);
    expect(visibleRows(rows, { query: 'SHARED a' })).toHaveLength(2);
    expect(visibleRows(rows, { query: 'missing' })).toHaveLength(0);
    expect(modelExportRows(paired).map(g => g.headline.score)).toEqual([0, 8]);
    expect(modelExportRows(paired).every(g => !g.history.length && g.displayedRank == null)).toBe(true);
    const target = {};
    renderTestedModels(target, data);
    expect(target.innerHTML).toContain('<strong>0.00</strong>');
    expect(target.innerHTML).toContain('Unscored');
    expect(target.innerHTML).not.toContain('9.00');
});
test('score sorts use the podium order, and the default reads the better mode of each row', () => {
    const { scoredRuns, topRuns } = loadLeaderboardTextModules();
    const run = (score, covered) => ({ scored: { entry: { score, catalogProgress: { covered, total: 100 } } } });
    const row = (model, modes) => ({ identity: model, model, host: 'east', modes, time: 0 });
    const rows = [
        row('complete', { off: run(6, 100) }),
        row('nearly', { off: run(7.5, 95), on: run(9, 96) }),
        row('one-question', { off: run(10, 1) }),
        row('half', { off: run(4, 100), on: run(9.9, 42) }),
        row('on-only', { on: run(9.6, 97) }),
        row('untested', { off: { observed: {} } })
    ];
    const order = (sort, ascending = false) => visibleRows(rows, { sort, ascending }).map(r => r.model);
    // A nearly complete run passes a complete one on score. A handful of questions passes nobody.
    expect(order('off')).toEqual(['nearly', 'complete', 'half', 'one-question', 'on-only', 'untested']);
    expect(order('off', true)).toEqual(['half', 'complete', 'nearly', 'one-question', 'on-only', 'untested']);
    expect(order('on')).toEqual(['on-only', 'nearly', 'half', 'complete', 'one-question', 'untested']);
    expect(order('best')).toEqual(['on-only', 'nearly', 'complete', 'half', 'one-question', 'untested']);
    expect(topRuns(scoredRuns(rows, ['off', 'on'])).map(r => r.model)).toEqual(order('best').slice(0, 4));
    expect(topRuns(scoredRuns(rows, ['off'])).map(r => r.model)).toEqual(order('off').slice(0, 3));
    // With one mode on the page, the best score is that mode's score.
    expect(visibleRows(rows, { sort: 'best' }, ['off']).map(r => r.model)).toEqual(order('off'));
});

test('separates graded but unranked attempts from missing grades and untested settings', () => {
    const source = [{ key: 'excluded', reasoningMode: 'on', groups: [
        group('A', 'north', null, '2026-11-25', { attempts: { attempts: 10, evaluated: 9 }, filterReason: 'excluded_results' }),
        group('B', 'north', null, '2026-11-25', { attempts: { attempts: 2, evaluated: 0 } })
    ] }];
    const target = {};
    renderTestedModels(target, source);
    expect(target.innerHTML).toContain('Unranked');
    expect(target.innerHTML).toContain('9/10 graded');
    expect(target.innerHTML).toContain('Unscored');
    expect(target.innerHTML).toContain('0/2 graded');
    expect(target.innerHTML).toContain('Not tested');
    expect(target.innerHTML).not.toMatch(/0\.00|data-completion=/);
    expect(visibleRows(comparisonRows(source), { both: true })).toHaveLength(0);
});

test('last tested tracks a newer observation while the measured score keeps its own series', () => {
    const data = [
        { key: 'scores', reasoningMode: 'on', groups: [group('A', 'east', 6, '2026-11-01'), group('B', 'east', 7, '2026-11-15')] },
        { key: 'recent', reasoningMode: 'on', groups: [
            group('A', 'east', null, '2026-11-30', { attempts: { attempts: 7, evaluated: 7 } })
        ] }
    ];
    const [first] = visibleRows(comparisonRows(data), {});
    expect(first.model).toBe('A');
    expect(first.time).toBe(Date.parse('2026-11-30'));
    expect(modelExportRows([first])[0].headline.score).toBe(6);
    const target = {};
    renderTestedModels(target, data);
    expect(target.innerHTML).toContain('data-open-series="recent">Newer test');
    expect(target.innerHTML).toContain('7/7 graded');
    expect(target.innerHTML).toContain('data-open-series="scores">View series');
});

test('an active single-mode filter never creates a misleading empty column or a pooled score', () => {
    const source = [{ key: 'one', reasoningMode: 'off', groups: [group('Only', 'east', 9, '2026-11-04')] }];
    const target = {};
    renderTestedModels(target, source, { mode: 'off' });
    expect(target.innerHTML).not.toMatch(/Reasoning on|Not tested/);
    renderTestedModels(target, source);
    expect(target.innerHTML).toContain('Not tested');
    expect(target.innerHTML).not.toContain('0.00');
});

test('a short retest stays separate from the broader ranked or diagnostic series, including in CSV', () => {
    const text = loadLeaderboardTextModules();
    const { renderTestedModels: render } = loadBrowserModule('leaderboard-v2/tested-models.js', 'renderTestedModels', {
        ...text, ...loadBrowserModule('leaderboard-v2/paired-evidence.js', 'evidenceHtml', text)
    });
    const series = [
        { key: 'broad', reasoningMode: 'on', groups: [
            group('A', 'local', 8, '2026-10-20', { budgetFailures: 2, promptCoverage: { covered: 10 },
                executionBudget: { output: 2048, context: 8192 } }),
            group('B', 'local', null, '2026-10-20', { attempts: { attempts: 10, evaluated: 8 } })
        ] },
        { key: 'retest', reasoningMode: 'on', groups: [
            group('A', 'local', 7, '2026-10-25', { promptCoverage: { covered: 2 },
                cohortScore: { mean10: 10 }, executionBudget: { output: 4096, context: 16384 } }),
            group('B', 'local', null, '2026-10-25', { attempts: { attempts: 2, evaluated: 1 } })
        ] }
    ];
    for (const order of [series, [...series].reverse()]) {
        const rows = comparisonRows(order);
        expect(rows.map(r => r.time)).toEqual([Date.parse('2026-10-25'), Date.parse('2026-10-25')]);
        const exported = modelExportRows(rows);
        expect(exported.map(g => g.headline.latestTimestamp)).toEqual(['2026-10-20', '2026-10-20']);
        const [headers, first] = text.buildCsvFromGroups(exported).split('\n').map(line => line.split(','));
        expect(first[headers.indexOf('budgetFailures')]).toBe('2');
        expect(first[headers.indexOf('outputTokenLimit')]).toBe('2048');
        expect(first[headers.indexOf('contextWindow')]).toBe('8192');
        const target = {};
        render(target, order);
        expect(target.innerHTML).toContain('<strong>8.00</strong>');
        expect(target.innerHTML).toContain('2 × 0 · Output limit');
        expect(target.innerHTML).toContain('8/10 graded');
        expect(target.innerHTML).toContain('2,048 output limit · 8,192 context');
        expect(target.innerHTML).toContain('4,096 output limit · 16,384 context · Mean grade 10.00/10');
        expect(target.innerHTML).toContain('1/2 graded');
        expect(target.innerHTML.match(/data-open-series="retest">Newer test/g)).toHaveLength(2);
    }
});
