const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');

const { renderTestedModels, testedModelRows } = loadBrowserModule('leaderboard-v2/tested-models.js',
    'renderTestedModels, testedModelRows', loadLeaderboardTextModules());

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
