// The model table is a descriptive order across protocols. A focused view
// uses one vote per answered question. It never replaces a generalist grade,
// a comparison within one protocol, or the server's completion manifest.
import { esc } from './verdict.js';
import { BENCHMARK_CATEGORY_META } from '../benchmark-categories.js';

// These are question filters, not production workload measurements.
const profiles = new Map([
    ['brain', ['Big Brain', ['agent', 'coding', 'reasoning', 'math']]],
    ['assistant', ['Nestor', ['instruction', 'translation']]],
    ['development', ['Coding Team', ['coding', 'agent']]]
]);

function totals(cells, core) {
    let covered = 0, total = 0, sum = 0;
    const levels = new Map();
    for (const cell of cells) {
        const size = core ? cell.coreTotal : cell.total;
        const done = core ? cell.coreCovered : cell.covered;
        if (!size) continue;
        total += size;
        covered += done;
        sum += core ? cell.coreSum : cell.sum;
        if (!levels.has(cell.level)) levels.set(cell.level, { covered: 0, total: 0 });
        const level = levels.get(cell.level);
        level.covered += done;
        level.total += size;
    }
    const coverage = levels.size ? [...levels.values()].reduce((s, l) => s + l.covered / l.total, 0) / levels.size : 0;
    return { covered, total, coverage, score: covered ? Math.round(sum / covered * 100) / 100 : null };
}

export function selectionFor(entry, { level = '', domain = '' } = {}) {
    const cells = entry?.rankingCells;
    if (!cells?.length) return null;
    const focused = Boolean(level || domain);
    const profile = profiles.get(domain);
    const selected = cells.filter(c => (!domain || (profile ? profile[1].includes(c.category) : domain === c.category))
        && (!level || level === 'core' || String(c.level) === level));
    const view = totals(selected, level === 'core');
    if (profile) {
        view.profile = profile[0];
        view.missingDomains = profile[1].filter(key => !selected.some(c => c.category === key
            && (level === 'core' ? c.coreTotal : c.total) > 0));
    }
    if (!focused) view.score = entry.score;
    return { ...view, focused, level, domain, complete: !view.missingDomains?.length && view.total > 0 && view.covered === view.total };
}

// Only a full matched comparison can support a lead. Never reuse the
// generalist bootstrap interval for a subset or infer a tie from margins.
function comparisonStatus(items, focused) {
    if (focused) return 'Descriptive subset';
    if (items.length < 2) return 'No complete peer';
    const [leader, ...peers] = items.map(item => item.scored.entry);
    const cohort = leader.qualityCohortFingerprint;
    const budget = leader.executionBudget;
    if (!cohort || ![budget?.output, budget?.context].every(n => Number.isInteger(n) && n > 0))
        return 'Protocol unknown';
    if (peers.some(e => e.qualityCohortFingerprint !== cohort
        || e.executionBudget?.output !== budget.output || e.executionBudget?.context !== budget.context))
        return 'Different test settings';
    const scorer = leader.verdict?.scorerVersion;
    const judges = entry => JSON.stringify([...(entry.judgeModels || [])].sort());
    if (!scorer || !leader.judgeModels?.length || peers.some(e =>
        e.verdict?.scorerVersion !== scorer || judges(e) !== judges(leader))) return 'Check scorer and judges';
    if (items.some(i => i.scored.entry.verdict?.authoritative !== true)) return 'Provisional grading';
    if (leader.unresolvedPeers || peers.some(e => e.score === leader.score)) return 'No clear lead';
    for (const item of items.slice(1)) {
        const pair = item.scored.entry.pairedComparison;
        const ref = pair?.reference;
        if (pair?.sameSeries !== true || !ref || ref.model !== leader.model || ref.host !== leader.host
            || ref.cohort !== cohort || pair.prompts !== items[0].selection.total
            || pair.prompts !== item.selection.total || ![pair.low, pair.high, pair.gap].every(Number.isFinite)
            || pair.low > pair.high || Math.abs(pair.gap - (item.selection.score - leader.score)) > 0.011)
            return 'Needs matched prompts';
        if (pair.unresolved !== false || pair.high >= 0 || pair.gap >= 0) return 'No clear lead';
    }
    if (items.some(i => {
        const panel = i.scored.entry.rankingStability?.panel;
        return !panel?.questions?.length || panel.additional !== 0 || panel.unknown !== 0
            || !panel.questions.every(q => Number.isInteger(q.seeds) && q.seeds >= 3);
    })) return 'Repeat panel pending';
    return '';
}

// Do not rank an incomplete run as though the missing levels were observed.
// Positions are independent across modes and ignore text search and sort.
export function rankModels(rows, scope) {
    const focused = Boolean(scope.level || scope.domain);
    for (const mode of ['off', 'on']) {
        const complete = [];
        for (const row of rows) {
            const item = row.modes[mode];
            if (!item) continue;
            const view = selectionFor(item.scored?.entry, scope);
            item.selection = view || (focused ? { level: scope.level, domain: scope.domain, focused, total: 0, covered: 0, coverage: 0, score: null } : null);
            if (view?.complete && Number.isFinite(view.score)) complete.push(item);
            else if (view?.missingDomains?.length) view.status = 'Missing domains: ' + view.missingDomains.join(', ');
        }
        complete.sort((a, b) => b.selection.score - a.selection.score);
        const reason = comparisonStatus(complete, focused);
        complete.forEach(({ selection: view }, i) => {
            view.status = reason || (i ? 'Behind leader' : 'Paired lead');
        });
    }
    for (const row of rows) {
        row.both = ['off', 'on'].every(m => focused ? row.modes[m]?.selection?.covered : row.modes[m]?.scored);
    }
}

function categoryLabel(key) {
    return BENCHMARK_CATEGORY_META[key]?.label || key;
}

export function wireRankingFilters(main, rows, state, change) {
    const level = main.querySelector('[data-lb-level]');
    const domain = main.querySelector('[data-lb-domain]');
    const cells = rows.flatMap(r => ['off', 'on'].flatMap(m => r.modes[m]?.scored?.entry.rankingCells || []));
    if (!level || !domain || !cells.length) return false;
    const levels = [...new Set(cells.map(c => c.level))].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
    const categories = [...new Set(cells.map(c => c.category))].sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)));
    level.innerHTML = '<option value="">All levels</option>'
        + (cells.some(c => c.coreTotal) ? '<option value="core">Quick sample</option>' : '')
        + levels.map(l => `<option value="${esc(String(l))}">${l == null ? 'Unclassified' : 'Level ' + esc(l)}</option>`).join('');
    domain.innerHTML = '<option value="">All domains</option>'
        + '<optgroup label="Role samples · one vote per question">'
        + [...profiles].map(([id, [label, keys]]) =>
            `<option value="${id}">${label} · ${keys.map(categoryLabel).join(' + ')}</option>`).join('')
        + '</optgroup>'
        + categories.map(c => `<option value="${esc(c)}">${esc(categoryLabel(c))}</option>`).join('');
    for (const [control, key] of [[level, 'level'], [domain, 'domain']]) {
        control.value = state[key] || '';
        if (!control.value) control.value = '';
        state[key] = control.value;
        control.addEventListener('change', () => {
            state[key] = control.value;
            change();
        });
    }
    main.querySelector('[data-lb-scope]').hidden = false;
    return true;
}

function stabilityHtml({ repeated, varied, panel }) {
    const estimate = panel.additional && Number.isFinite(panel.estimatedMs)
        ? ` · ~${Math.ceil(panel.estimatedMs / 1000)} s generation` : '';
    const advice = panel.additional ? `${panel.additional} extra generations${estimate}`
        : panel.unknown ? 'Check seed history' : 'Three seeds already recorded';
    return `<details class="lb-stability"><summary>Repeatability · ${repeated} repeated questions</summary>
        <p>${repeated ? varied + ' with varying grades.' : 'Variation between runs is unknown.'}
        Fixed sample across domains · ${panel.questions.length} questions · target of three distinct seeds.</p>
        <p>${advice}${panel.unknown ? ' · ' + panel.unknown + ' without seed data' : ''}. Estimate only, excluding grading.</p>
        <ul>${panel.questions.map(q => `<li>${esc(q.name)} <small>· ${q.seeds ? q.seeds + ' distinct seeds' : 'seed unknown'}</small></li>`).join('')}</ul>
    </details>`;
}

export function rankingDetail(entry) {
    const p = entry.catalogProgress;
    if (!p?.byLevel?.length) return '';
    const meanCoverage = selectionFor(entry)?.coverage;
    const hasScores = Number.isFinite(meanCoverage);
    const completion = hasScores ? `Mean completion by level ${(100 * meanCoverage).toFixed(1)}%` : '';
    const core = p.core ? `Quick sample ${p.core.covered}/${p.core.total} · ` : '';
    const note = p.budgetOnly ? ` · ${p.budgetOnly} covered by a budget failure alone` : '';
    const levels = p.byLevel.map(x => {
        const stats = selectionFor(entry, { level: String(x.level) });
        const score = stats?.score;
        return `<div><span>${x.level == null ? 'Other' : 'L' + esc(x.level)}</span>
            <progress value="${x.covered}" max="${x.total}" aria-label="Level ${esc(x.level ?? 'unclassified')} completion"></progress>
            <span>${x.covered}/${x.total}</span><b>${Number.isFinite(score) ? score.toFixed(2) : hasScores ? '—' : ''}</b></div>`;
    }).join('');
    return `<div class="lb-levels"><p>${core}Catalog ${p.covered}/${p.total}${note}</p>
        <p>Difficulty · questions completed${hasScores ? ' · mean grade' : ''}</p>${levels}
        <small>${esc(p.version)}${hasScores ? ' · ' + completion + ' · One mean per question. The overall score uses the scoring profile.' : ''}</small></div>
        ${entry.rankingStability ? stabilityHtml(entry.rankingStability) : ''}`;
}
