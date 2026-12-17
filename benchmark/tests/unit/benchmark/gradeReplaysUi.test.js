'use strict';

const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');

const text = loadLeaderboardTextModules();
const { REASONING_LABELS } = loadBrowserModule('leaderboard-v2/comparison-series.js', 'REASONING_LABELS');
const scope = { includeCloud: true, scoreAxis: 'quality', level: 'all', mode: 'all', hostNameMap: { east: 'East' } };
const pair = { promptId: 'p', name: 'Example', originalScore: 7, qualityScore: 0, anchorScore: 8,
    batchId: 'a'.repeat(24), anchorBatchId: 'b'.repeat(24) };
const anchor = { model: 'Cloud & Co', count: 15, think: true, cohort: 'abcdefghijk' };
const direct = { model: 'Local', host: 'east', think: false, cohort: 'id1', graded: 12, items: [pair] };
const envelope = (rows, cloud = anchor) => ({
    status: 'success', data: { anchor: cloud, scorerVersion: 'a.b.c', judgeModel: 'Grader', rows }
});

function mount(response, filters = {}) {
    const apiFetch = jest.fn(async () => response);
    const api = loadBrowserModule('leaderboard-v2/api.js', 'fetchGradeReplays', { apiFetch });
    const { loadGradeReplays } = loadBrowserModule('leaderboard-v2/grade-replays.js',
        'loadGradeReplays', { ...text, REASONING_LABELS, ...api });
    const container = { hidden: true, innerHTML: '' };
    const ready = loadGradeReplays(container, { ...scope, ...filters });
    return { apiFetch, container, ready };
}

test('pairs only matching questions inside each series and keeps the original scores and batches available', async () => {
    const second = { ...pair, promptId: 'q', qualityScore: 9, anchorScore: 10, originalScore: 0 };
    const { apiFetch, container, ready } = mount(envelope([direct, {
        ...direct, think: true, cohort: 'id2', items: [pair, second]
    }]));
    await ready;
    expect(apiFetch).toHaveBeenCalledWith('/benchmark/api/benchmark/grade-replays/comparison', { cache: 'no-store' });
    expect(container.hidden).toBe(false);
    const html = container.innerHTML;
    expect(html).toContain('Cloud &amp; Co');
    expect(html).toContain('Cloud · Reasoning on · 15 questions');
    expect(html).toContain('Scorer a.b.c · Judge Grader');
    expect(html).toContain('East · Reasoning off');
    expect(html).toContain('East · Reasoning on');
    expect(html).toContain('1 shared<small>12 regraded');
    expect(html).toContain('2 shared<small>12 regraded');
    expect(html).toContain('0.00<small>Regraded');
    expect(html).toContain('8.00<small>Cloud');
    expect(html).toContain('4.50<small>Regraded');
    expect(html).toContain('9.00<small>Cloud');
    expect(html).toContain('<td data-label="Original">7.00</td>');
    expect(html).toContain(`/benchmark/results-explorer?batchId=${pair.batchId}`);
    expect(html).toContain(`/benchmark/results-explorer?batchId=${pair.anchorBatchId}`);
    expect(html).not.toContain('<details open');
});

test.each([
    { includeCloud: false }, { scoreAxis: 'subjective' }, { selectedHost: 'test' }, { level: 'advanced' }, { mode: 'on' }
])('makes no cloud comparison request when outside its scope (%j)', async filters => {
    const { ready, container, apiFetch } = mount(envelope([direct]), filters);
    await ready;
    expect(apiFetch).not.toHaveBeenCalled();
    expect(container.hidden).toBe(true);
});

test.each([
    null, envelope([direct], null), envelope([]), envelope([{ ...direct, items: [] }]),
    envelope([{ ...direct, items: [pair, pair] }]), envelope([{ ...direct, items: [{ ...pair, qualityScore: null }] }]),
    envelope([{ ...direct, items: [{ ...pair, anchorScore: 11 }] }]), envelope([{ ...direct, graded: 0 }])
])('hides missing or ambiguous evidence rather than manufacturing a score (%#)', async response => {
    const { ready, container } = mount(response);
    await ready;
    expect(container.hidden).toBe(true);
    expect(container.innerHTML).toBe('');
});

test('escapes prompt and source text and refuses malformed batch links', async () => {
    const { ready, container } = mount(envelope([{ ...direct, model: '<script>',
        items: [{ ...pair, batchId: '" onclick="', name: '<img>', originalScore: null }] }]));
    await ready;
    expect(container.innerHTML).toContain('&lt;script&gt;');
    expect(container.innerHTML).toContain('&lt;img&gt;');
    expect(container.innerHTML).toContain('<td data-label="Original">—</td>');
    expect(container.innerHTML).not.toContain('onclick');
});
