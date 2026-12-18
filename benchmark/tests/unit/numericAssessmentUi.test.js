'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadBrowserModule, loadLeaderboardTextModules, PUBLIC_JS } = require('../helpers/browserModule');

const numeric = loadBrowserModule('components/numeric-assessment.js', 'renderNumericAssessment, renderNumericSummary');
const assessment = {
    correct: false, answerScore: 0, reasoningScore: 8, method: 8, rigor: 8, clarity: 8,
    rule: 'blended', requiresReasoning: true, rankingScore: 1.6, recordedScore: 4.9, replayed: true
};
const result = {
    _id: 'sample', quality_score: 4.9, scoring_method: 'decomposed',
    quality_breakdown: { answer_correctness: 5, method: 8, rigor: 8, clarity: 8 },
    numericAssessment: assessment, thinking: 'private trace'
};

test('the explorer opens the shared detail from a table button and retains the recorded grade on the judging tab', async () => {
    const modal = { style: {} };
    const content = { querySelectorAll: () => [] };
    const tab = { dataset: { tab: 'judging' }, classList: { add() {}, remove() {} },
        addEventListener: (_, handler) => { tab.click = handler; } };
    const browser = vm.createContext({
        addEventListener() {}, URLSearchParams,
        document: {
            addEventListener() {}, getElementById: id => id === 'testInspectorModal' ? modal : content,
            querySelectorAll: selector => selector === '.inspector-tab' ? [tab] : [],
            createElement: () => ({ get innerHTML() { return this.textContent; } })
        },
        fetch: jest.fn(async () => ({ ok: true, json: async () => ({ data: result }) }))
    });
    browser.window = browser;
    for (const script of ['results-explorer.js', 'results-explorer-charts.js']) {
        vm.runInContext(fs.readFileSync(path.join(PUBLIC_JS, script), 'utf8'), browser);
    }
    const inspector = fs.readFileSync(path.join(PUBLIC_JS, 'results-explorer-inspector.js'), 'utf8');
    const server = fs.readFileSync(path.join(PUBLIC_JS, '../../server.js'), 'utf8');
    expect(server).toContain('<script type="module" src="/benchmark/js/results-explorer-inspector.js"></script>');
    // An ES module only exposes explicit window bindings to classic scripts.
    vm.runInContext(`(function (renderNumericAssessment) { 'use strict';\n${inspector.replace(/^import .*;$/gm, '')}\n})`,
        browser)(numeric.renderNumericAssessment);
    expect(browser.renderTableRow(result)).not.toContain('Visible reasoning');
    await browser.openTestInspector(result._id);
    expect(browser.fetch).toHaveBeenCalledWith('/benchmark/api/benchmark/results/sample');
    expect(content.innerHTML).toContain('Incorrect</b> · 0.0/10');
    expect(content.innerHTML).toContain('Visible reasoning</dt><dd><b>8.0/10');
    expect(content.innerHTML).toContain('Ranking score <b>1.6/10');
    expect(content.innerHTML).toContain('80%');
    expect(content.innerHTML).toContain('20%');
    expect(content.innerHTML).toContain('Recorded quality 4.9/10');
    expect(content.innerHTML).not.toContain(result.thinking);
    tab.click();
    expect(content.innerHTML).toContain('Recorded score breakdown');
    expect(content.innerHTML).toContain('Visible reasoning');
    expect(content.innerHTML).not.toContain('LLM judge evaluates response');
    browser.closeTestInspector();
    expect(modal.style.display).toBe('none');
});

test('unknown answer, missing written work and a real zero are distinct', () => {
    const render = changes => numeric.renderNumericAssessment({
        ...result, answer_diagnostics: { kind: 'number', formatCompliant: null },
        numericAssessment: { ...assessment, method: null, rigor: null, clarity: null, reasoningScore: null,
            rankingScore: null, ...changes }
    });
    const unresolved = render({ correct: null, answerScore: null });
    expect(unresolved).toContain('Unresolved');
    expect(unresolved).toContain('Not assessed');
    expect(unresolved).toContain('Unknown');
    expect(unresolved).not.toMatch(/Incorrect|0\.0\/10|Ranking score/);
    expect(render({})).toContain('Ranking pending');
    expect(render({})).not.toContain('Ranking score');
    const zero = render({ rankingScore: 0, reasoningScore: 0, method: 0 });
    expect(zero).toContain('Visible reasoning</dt><dd><b>0.0/10');
    expect(zero).toContain('Method 0.0/10');
    expect(zero).toContain('Ranking score <b>0.0/10');
    expect(render({ rule: 'human', rankingScore: 7 })).toContain('human review');
    const replay = render({ recordedScore: 8 });
    expect(replay).toContain('Recorded quality 4.9/10');
    expect(replay).toContain('Replayed quality 8.0/10');
    expect(render({ rule: 'existing', rankingScore: 4.9 })).toContain('keeps the recorded grade');
    expect(render({ rule: 'answer-only', requiresReasoning: false, rankingScore: 0 })).toContain('Only the final answer');
    expect(numeric.renderNumericAssessment({})).toBe('');
});

test('the batch and Courthouse detail reuse the assessment without changing the saved grade', () => {
    const stubs = { ...numeric, scoreColor: () => 'gray', fmtMs: String, fmtNum: String, escHtml: String,
        levelBadge: () => '', isJudgeReady: () => true, renderRawCuratedJudgePanes: () => '' };
    const { judgingDecisionTree } = loadBrowserModule('benchmark-v2/live-detail.js', 'judgingDecisionTree', stubs);
    const { buildPanelHTML } = loadBrowserModule('courthouse-v2/detail-panel.js', 'buildPanelHTML', {
        ...stubs, ...loadBrowserModule('courthouse-v2/evidence-provenance.js', 'evidenceProvenance, evidenceBadge')
    });
    const record = { ...result, thinking: null };
    for (const html of [judgingDecisionTree(record), buildPanelHTML(record, [])]) {
        expect(html).toContain(numeric.renderNumericAssessment(record));
        expect(html).toContain('Recorded quality');
    }
    expect(judgingDecisionTree({ ...record, numericAssessment: null })).not.toContain('Visible reasoning');
});

test('the main leaderboard keeps series counts out of the row and independent of level selection', () => {
    const stubs = { ...numeric, ...loadLeaderboardTextModules(), catalogProgressHtml: () => '' };
    const { groupsFromResponse } = loadBrowserModule('leaderboard-v2/view-model.js', 'groupsFromResponse', stubs);
    const { rankModels } = loadBrowserModule('leaderboard-v2/ranking-view.js', 'rankModels', stubs);
    const { tableRow, comparisonRows } = loadBrowserModule('leaderboard-v2/tested-models.js', 'tableRow, comparisonRows', stubs);
    const summary = { checked: 4, correct: 0, unresolved: 1, reasoningCount: 2, reasoningMean: 0, rule: 'blended' };
    const data = { leaderboard: [{ model: 'fixture', host: 'test', generalistScore: 63, verdict: { comparable: true },
        rankingCells: [{ level: 1, category: 'math', covered: 1, total: 1, sum: 7 }], numericAssessment: summary }] };
    const groups = groupsFromResponse(data, { scoreAxis: 'quality' });
    const rows = comparisonRows([{ key: 'one', reasoningMode: 'off', groups }]);
    rankModels(rows, { level: '1' });
    const [row, details] = tableRow(rows[0], 0, ['off'], false).split('<tr class="lb-expand"');
    expect(row).not.toMatch(/Numeric answers|0\/4 correct|visible reasoning|1 unresolved/i);
    expect(row).toContain('7.00');
    expect(details).toContain('0/4 correct');
    expect(details).toContain('1 unresolved');
    expect(details).toContain('0.0/10 · 2 attempts');
    expect(details).toContain('Full series including repeats');
    expect(details).toContain('Level and domain filters do not apply');
    expect(details).toContain('80%');
    expect(numeric.renderNumericSummary({ ...summary, checked: 0, reasoningCount: 0 })).not.toMatch(/0\/0|0\.0\/10/);
    expect(numeric.renderNumericSummary(null)).toBe('');
});

test('shows the arithmetic contradiction alongside the original blind rigor as safe text', () => {
    const calculationChecks = { status: 'contradiction', judgeRigor: 10,
        examples: [{ kind: 'finite-sum', expression: '2T = 15 × 31<img>', left: '930', right: '465' }] };
    const html = numeric.renderNumericAssessment({ numericAssessment: { ...assessment, rigor: 0, calculationChecks } });
    expect(html).toContain('2T = 15 × 31&lt;img&gt;');
    expect(html).not.toContain('<img>');
    expect(html).toContain('930 ≠ 465');
    expect(html).toContain('blind judge gave 10.0/10');
    expect(html).toContain('Rigor 0.0/10');
    expect(numeric.renderNumericAssessment(result)).not.toContain('Intermediate calculation');
});
