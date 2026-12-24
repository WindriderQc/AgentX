'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..', '..');
const read = (...segments) => fs.readFileSync(path.join(root, ...segments), 'utf8');

function loadExplorerHelpers() {
    const sourcePath = path.join(root, 'public', 'js', 'results-explorer.js');
    const source = `${fs.readFileSync(sourcePath, 'utf8')}
module.exports = { buildResultsParams, renderEvidenceAge, formatRecordedAt, renderTableRow };`;
    const context = {
        module: { exports: {} },
        exports: {},
        console,
        URLSearchParams,
        location: { search: '', pathname: '/results-explorer' },
        history: { replaceState: jest.fn() },
        escapeHtml: value => String(value),
        document: {
            addEventListener: jest.fn(),
            querySelectorAll: jest.fn(() => []),
            getElementById: jest.fn(() => null)
        }
    };
    context.window = context;
    context.globalThis = context;
    vm.runInNewContext(source, context, { filename: sourcePath });
    return context.module.exports;
}

describe('Results Explorer trust surface', () => {
    const view = read('views', 'pages', 'results-explorer.ejs');
    const main = read('public', 'js', 'results-explorer.js');
    const charts = read('public', 'js', 'results-explorer-charts.js');
    const inspector = read('public', 'js', 'results-explorer-inspector.js');
    const route = read('routes', 'benchmark', 'results.js');
    const sharedLayout = read('..', 'core', 'views', 'layouts', 'main.ejs');

    test('states the age rule and never adds a stale demo evidence badge', () => {
        expect(view).toContain('Evidence age is based only on the recorded timestamp.');
        expect(view).toContain('Historical: more than 90 days.');
        expect(view).toContain('“Legacy scoring” appears only when that exact formula is stored');
        expect(`${view}\n${main}\n${inspector}`).not.toMatch(/demo[-_ ]?(?:data|result|evidence|badge)/i);
        expect(sharedLayout).toContain('data-agentx-profile=');
        expect(sharedLayout).not.toContain('class="demo-profile-home"');
    });

    test('explains a content-only JSON pass in the results row and the inspector', () => {
        const { renderTableRow } = loadExplorerHelpers();
        const result = {
            _id: 'fixture', model: 'test', response: 'wrapped',
            quality_score: 4.5, json_diagnostics: { contentCorrect: true, formatCompliant: false, source: 'wrapped' }
        };
        const html = renderTableRow(result);
        expect(html).toContain('JSON content · Correct');
        expect(html).toContain('Raw JSON format · Fail');
        expect(html).toContain('Markdown');
        expect(html).toContain('4.5');
        expect(inspector).toContain('window.renderAnswerChecks(r)');
        expect(renderTableRow({ ...result, json_diagnostics: null })).not.toContain('JSON content');
    });

    test('shows recorded non-JSON components only when both exist, preserving zero scores', () => {
        const { renderTableRow } = loadExplorerHelpers();
        const result = { _id: 'fixture', model: 'test', semantic_score: 8, format_score: 0 };
        const html = renderTableRow(result);
        expect(html).toContain('Recorded content · 8.0/10');
        expect(html).toContain('Recorded format · 0.0/10');
        expect(renderTableRow({ ...result, format_score: null })).not.toContain('Recorded content');
    });

    test('shows the original and replayed grade even after a later change to the current grade', () => {
        const { renderTableRow } = loadExplorerHelpers();
        const result = {
            _id: 'numeric', model: 'test', scorer_version: '2.23.0', quality_score: 8,
            scorer_history: [{
                scorer_version: '2.23.0', quality_score: 0, target_scorer_version: '2.24.0',
                target_quality_score: 10, rules: ['numeric_replay'], carried_at: '2026-10-08T11:24:00.000Z'
            }]
        };
        const html = renderTableRow(result);
        expect(html).toContain('Numeric rescore');
        expect(html).toContain('0/10 (v2.23.0) → 10/10 (v2.24.0)');
        expect(html).toContain('datetime="2026-10-08T11:24:00.000Z"');
        expect(inspector).toContain('window.renderScoreHistory(r)');
        expect(renderTableRow({ ...result, scorer_history: [] })).not.toContain('Score history');
    });

    test('retains earlier grades without inventing an unknown time or destination', () => {
        const { renderTableRow } = loadExplorerHelpers();
        const html = renderTableRow({
            _id: 'legacy', model: 'test', quality_score: 9, scorer_version: '2.24.0',
            scorer_history: [{ scorer_version: '2.19.0', quality_score: 4.5 }]
        });
        expect(html).toContain('4.5/10 (v2.19.0)');
        expect(html).not.toContain('→ 9/10');
        expect(html).not.toContain('Invalid Date');
    });

    test('renders age and explicit legacy scoring independently', () => {
        const { renderEvidenceAge, formatRecordedAt } = loadExplorerHelpers();
        const html = renderEvidenceAge({
            evidence_era: 'historical',
            evidence_age_days: 140,
            legacy_scoring: true
        });
        expect(html).toContain('Historical');
        expect(html).toContain('140 days old');
        expect(html).toContain('Legacy scoring');

        const recent = renderEvidenceAge({
            evidence_era: 'recent',
            evidence_age_days: 2,
            legacy_scoring: false
        });
        expect(recent).toContain('Recent');
        expect(recent).not.toContain('Legacy scoring');
        expect(renderEvidenceAge({
            evidence_era: 'undated',
            evidence_age_days: null
        })).toContain('age unavailable');
        expect(formatRecordedAt({ timestamp: null })).toContain('Not recorded');
    });

    test('requests one server-filtered page with newest-first ordering', () => {
        const { buildResultsParams } = loadExplorerHelpers();
        const params = buildResultsParams(2, {
            models: ['model-a'],
            categories: ['reasoning'],
            evidenceEra: 'historical',
            levelMin: '1',
            levelMax: '5',
            qualityMin: '0',
            qualityMax: '10'
        }, true);
        expect(params.get('offset')).toBe('50');
        expect(params.get('limit')).toBe('50');
        expect(params.get('sort')).toBe('timestamp');
        expect(params.get('sortDir')).toBe('desc');
        expect(params.get('includeEvidenceMeta')).toBe('true');
        expect(params.get('includeFacets')).toBe('true');
        expect(params.get('models')).toBe('model-a');
        expect(params.get('categories')).toBe('reasoning');
        expect(params.get('evidenceEra')).toBe('historical');
        expect(main).toContain('/api/benchmark/results/advanced?');
        expect(main).not.toContain('/api/benchmark/results?page=');
    });

    test('the table preserves recorded zero timings and treats missing values separately', () => {
        const { renderTableRow } = loadExplorerHelpers();
        const record = { _id: 'zero', model: 'model-a', latency: 0, tokens_per_sec: 0 };
        const zero = renderTableRow(record);
        expect(zero).toContain('<td>0</td>');
        expect(zero).toContain('<td>0.0</td>');
        const missing = renderTableRow({ ...record, latency: null, tokens_per_sec: null });
        expect(missing).not.toContain('<td>0</td>');
        expect(missing).not.toContain('<td>0.0</td>');
        expect(missing).toContain('<td>N/A</td>');
    });

    test('labels page-only aggregates and makes pagination stable and count-backed', () => {
        expect(view.match(/Visible page/g)?.length).toBeGreaterThanOrEqual(4);
        expect(charts).toContain('Matching Results');
        expect(charts).toContain('Models on Page');
        expect(charts).toContain('Page Avg Quality');
        expect(charts).toContain("'evidence_age_days', 'legacy_scoring', 'timestamp'");
        expect(charts).toContain('Showing ${start}–${end} of ${total} matching results');
        expect(charts).not.toContain("parent.innerHTML = '<div");
        expect(charts).toContain('setChartEmptyState(ctx, true');
        expect(route).toContain('sortSpec._id = sortDir');
        expect(route).toContain('totalPages');
        expect(route).toContain('returned: results.length');
        expect(inspector).toContain('Age band uses only this timestamp');
    });
});
