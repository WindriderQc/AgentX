// One model and host per row. The two settings are observations with
// independent dates, provenance and completion plans, never a merged rank.
import { esc, reasonLabel, shortCohort } from './verdict.js';
import { formatDate, numericRevisionText } from './cohort-history.js';
import { catalogProgressHtml } from './catalog-completion.js';
import { rankModels, rankingDetail, wireRankingFilters } from './ranking-view.js';
import { evidenceHtml } from './paired-evidence.js';
import { PLACE_COVERAGE, categoryStrip, compareStandings, renderShowcase, runStanding } from './showcase.js';
import { renderNumericSummary } from '../components/numeric-assessment.js';
import { buildCsvFromGroups, csvFilename, downloadCsv } from './leaderboard-csv.js';
import { CATEGORY_KEYS, BENCHMARK_CATEGORY_META } from '../benchmark-categories.js';

const modeNames = { off: 'Reasoning off', on: 'Reasoning on', mixed: 'Mixed reasoning', unknown: 'Unknown reasoning mode' };
const icon = name => `<i aria-hidden="true" class="fas fa-${name}"></i>`;
const dateLabel = value => {
    const text = formatDate(value);
    return text ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'No date';
};

// Short follow-up runs should not replace a more representative score.
// Use distinct prompts for scores, graded attempts for unranked observations.
function prefer(candidate, current) {
    return !current || candidate.coverage > current.coverage
        || (candidate.coverage === current.coverage && candidate.time > current.time);
}

export function testedModelRows(series) {
    const entries = new Map();
    for (const item of series) {
        for (const group of item.groups) {
            const entry = group.headline;
            const setting = item.reasoningMode || entry.reasoningMode;
            const mode = Object.hasOwn(modeNames, setting) ? setting : 'unknown';
            const identity = JSON.stringify([group.model, group.host]);
            const pair = JSON.stringify([mode, identity]);
            let row = entries.get(pair);
            if (!row) {
                row = {
                    identity, model: group.model, host: group.hostName || group.host, seriesCount: 0,
                    mode, modeLabel: item.modeLabel || modeNames[mode]
                };
                entries.set(pair, row);
            }
            row.seriesCount++;
            const eligible = group.comparable && !entry.filtered && Number.isFinite(entry.score);
            const coverage = eligible ? (entry.promptCoverage?.covered ?? entry.catalogProgress?.covered ?? 0)
                : (entry.attempts?.evaluated ?? 0);
            const measured = { entry, group, eligible, coverage, seriesKey: item.key, time: Date.parse(entry.latestTimestamp) || 0 };
            if (!row.latest || measured.time > row.latest.time) row.latest = measured;
            if (eligible && prefer(measured, row.scored)) row.scored = measured;
            if (!eligible && prefer(measured, row.observed)) row.observed = measured;
        }
    }
    const order = ['on', 'off', 'mixed', 'unknown'];
    return [...entries.values()].sort((a, b) =>
        order.indexOf(a.mode) - order.indexOf(b.mode)
        || (b.scored?.entry.score ?? -Infinity) - (a.scored?.entry.score ?? -Infinity)
        || a.model.localeCompare(b.model) || (a.host || '').localeCompare(b.host || ''));
}

export function comparisonRows(series) {
    const rows = new Map();
    for (const mode of testedModelRows(series)) {
        const { identity, model, host } = mode;
        if (!rows.has(identity)) rows.set(identity, {
            identity, model, host, modes: {}, time: 0, count: 0
        });
        const row = rows.get(identity);
        row.modes[mode.mode] = mode;
        row.time = Math.max(row.time, mode.latest.time);
        row.count += mode.seriesCount;
        row.both = Boolean(row.modes.off?.scored && row.modes.on?.scored);
    }
    return [...rows.values()];
}

// A score sort uses the podium's order. `best` reads the better mode of each
// row, so the top of the table and the default podium name the same runs.
export function visibleRows(rows, { query = '', both = false, sort = 'time', ascending = false }, modes = ['off', 'on']) {
    const terms = query.toLowerCase().trim().split(/\s+/);
    const scored = !['time', 'model'].includes(sort);
    const standing = row => (sort === 'best' ? modes : [sort]).map(mode => runStanding(row.modes[mode]))
        .reduce((best, run) => (compareStandings(run, best) < 0 ? run : best), null);
    const standings = new Map(scored ? rows.map(row => [row, standing(row)]) : []);
    return rows.filter(row => {
        const haystack = (row.model + ' ' + (row.host || '')).toLowerCase();
        return (!both || row.both) && terms.every(word => haystack.includes(word));
    }).sort((a, b) => {
        const name = a.model.localeCompare(b.model) || (a.host || '').localeCompare(b.host || '');
        if (scored) return compareStandings(standings.get(a), standings.get(b), ascending) || b.time - a.time || name;
        const byField = sort === 'model' ? name : a.time - b.time;
        return (ascending ? byField : -byField) || b.time - a.time || name;
    });
}

function status(row) {
    const entry = (row.scored || row.observed).entry;
    if (!row.scored) return reasonLabel(entry.filterReason || entry.verdict?.reasons?.[0] || 'no_score');
    const notes = [];
    if (!entry.fullScopeEligible || entry.catalogProgress?.missing) notes.push('partial coverage');
    if (!entry.verdict?.authoritative) notes.push('provisional', ...(entry.verdict?.authorityReasons || []).map(reasonLabel));
    return notes.join(' · ') || 'Validated';
}

function metric(value, unit, dp = 1) {
    return Number.isFinite(value) ? `${value.toFixed(dp)} ${unit}` : '—';
}

// Observation counts can include repeats and quarantined answers. They
// describe grading within a series, never coverage of the question bank.
function observation(entry) {
    if (!entry) return { state: 'Not tested', count: '' };
    const { attempts, evaluated } = entry.attempts || {};
    const counted = Number.isSafeInteger(attempts) && attempts > 0
        && Number.isSafeInteger(evaluated) && evaluated >= 0 && evaluated <= attempts;
    return {
        state: counted && evaluated > 0 ? 'Unranked' : 'Unscored',
        count: counted ? `${evaluated}/${attempts} graded` : ''
    };
}

function score(row, mode, scope) {
    const measurement = row && (row.scored || row.observed);
    const entry = measurement?.entry;
    const label = `<span class="lb-mode-label">${modeNames[mode]}</span>`;
    if (!row?.scored) {
        const note = row ? esc(status(row)) : 'No result for this mode in the selected series';
        const { state, count } = observation(entry);
        return `<div class="lb-missing" title="${note}">${label}<span><strong>—</strong> ${state}</span>
            ${count && !row.selection?.focused ? `<span class="lb-attempts">${count}</span>` : ''}</div>`;
    }
    const view = row.selection;
    const evidence = view?.status ? `<small class="lb-tie">${esc(view.status)}</small>` : '';
    const caution = view?.covered && view.covered < view.total
        ? `<small class="lb-tie" title="Mean percentage of questions covered across the selected levels. Each level counts equally.">Partial · ${(100 * view.coverage).toFixed(1)}% by level</small>` : '';
    if (view?.focused) {
        const labelText = view.covered ? 'Mean grade per question in this selection' : 'No scored questions in this selection';
        return `${label}<div class="lb-measure" title="${labelText}">
            <div class="lb-grade"><strong>${Number.isFinite(view.score) ? view.score.toFixed(2) : '—'}</strong></div>
            ${evidence}${caution}${categoryStrip(entry, scope)}${view.total ? catalogProgressHtml({ catalogProgress: { ...view, missing: view.total - view.covered } },
                { compact: true, focused: true }) : '<small class="lb-count">No questions</small>'}
        </div>`;
    }
    const margin = Number.isFinite(entry.confidence) ? entry.confidence.toFixed(2) : '';
    const speed = metric(entry.tokPerSec, 'tok/s');
    const time = Number.isFinite(entry.avgLatency)
        ? `<span class="lb-latency">${metric(entry.avgLatency / 1000, 's')} · </span>` : '';
    const progress = entry.catalogProgress ? catalogProgressHtml(entry, { compact: true }) : '';
    return `${label}<div class="lb-measure" title="${esc(dateLabel(entry.latestTimestamp) + ' · ' + status(row))}">
        <div class="lb-grade"><strong>${entry.score.toFixed(2)}</strong>${margin ? `<span>±${margin}</span>` : ''}</div>
        <span class="lb-speed" title="Mean latency and total output tokens per second on scored answers">${time}${speed}</span>
        ${evidence}${caution}${categoryStrip(entry, scope)}${progress || `<small class="lb-count">${esc(entry.testCount)} results</small>`}
        ${entry.budgetFailures ? `<small class="lb-count lb-budget">${esc(entry.budgetFailures)} × 0 · Output limit</small>` : ''}
    </div>`;
}

function categoryBars(entry) {
    const values = CATEGORY_KEYS.filter(k => Number.isFinite(entry.categoryScores?.[k]));
    if (!values.length) return '';
    return `<div class="lb-bars">${values.map(k => {
        const val = entry.categoryScores[k];
        return `<div><span>${esc(BENCHMARK_CATEGORY_META[k].label)}</span>
          <meter min="0" max="10" value="${val}" aria-label="${esc(BENCHMARK_CATEGORY_META[k].label)}"></meter>
          <b>${val.toFixed(2)}</b></div>`;
    }).join('')}</div>`;
}

function seriesLink(key, text) {
    return `<a href="#cb-series-${esc(encodeURIComponent(key))}" data-open-series="${esc(key)}">${text} ${icon('arrow-right')}</a>`;
}

function budgetLabel({ executionBudget }) {
    if (!executionBudget) return '';
    const { output, context } = executionBudget;
    return `${output.toLocaleString('en-US')} output limit · ${context.toLocaleString('en-US')} context`;
}

function detail(row, includeCoverage) {
    const { entry, seriesKey, time } = row.scored || row.observed;
    const series = seriesLink(seriesKey, 'View series');
    const newer = row.latest.time > time;
    const recent = observation(row.latest.entry);
    const mean = row.latest.eligible && row.latest.entry.cohortScore?.mean10;
    const latestResult = row.latest.eligible
        ? (Number.isFinite(mean) ? `Mean grade ${mean.toFixed(2)}/10` : `Score ${row.latest.entry.score.toFixed(2)}/10`)
        : recent.state;
    const newerDetails = [dateLabel(row.latest.entry.latestTimestamp), budgetLabel(row.latest.entry), latestResult, recent.count];
    const update = newer ? `<p>${seriesLink(row.latest.seriesKey, 'Newer test')} · ${esc(newerDetails.filter(Boolean).join(' · '))}</p>` : '';
    const version = entry.verdict?.scorerVersion;
    const jsonAndPair = row.scored && (entry.budgetFailures || entry.jsonDiagnostics || entry.pairedComparison || entry.unresolvedPeers)
        ? evidenceHtml(entry, { compact: true }) : '';
    const measurements = [
        dateLabel(entry.latestTimestamp), version && 'Scorer ' + version,
        numericRevisionText(entry.numericScoreRevisions),
        entry.qualityCohortFingerprint && shortCohort(entry.qualityCohortFingerprint), budgetLabel(entry)
    ].filter(Boolean);
    return `<section class="lb-evidence lb-${row.mode}">
        <div class="lb-detail-title"><h3>${esc(row.modeLabel)}</h3>${series}</div>
        <p>${esc(measurements.join(' · '))}</p>
        ${row.scored ? `<div class="lb-detail-metrics">
          <span>${row.selection?.focused ? 'Overall score' : 'Score'} <b>${entry.score.toFixed(2)}/10</b></span>
          <span>Speed <b>${metric(entry.tokPerSec, 'tok/s')}</b></span>
          <span>Mean latency <b>${metric(Number.isFinite(entry.avgLatency) ? entry.avgLatency / 1000 : null, 's', 2)}</b></span>
        </div>${categoryBars(entry)}` : ''}
        ${entry.numericAssessment ? renderNumericSummary(entry.numericAssessment, row.selection?.focused) : ''}
        ${(includeCoverage || row.selection?.focused) && entry.catalogProgress ? catalogProgressHtml(entry) : ''}
        ${entry.catalogProgress?.byLevel ? rankingDetail(entry) : ''}
        ${jsonAndPair}<p class="lb-reason">${esc(status(row))}</p>${update}
    </section>`;
}

function modelCell(row, id, open, latest, showAdditional) {
    const modes = Object.values(row.modes);
    const focused = modes.some(item => item.selection?.focused);
    const additional = focused ? [] : modes.filter(r => !['on', 'off'].includes(r.mode) && r.scored);
    const unavailable = modes.every(m => m.latest.entry.host_available === false);
    const host = `${icon('server')} ${esc(row.host || 'Unknown host')}${unavailable ? ' · Unavailable' : ''}`;
    const extra = additional.map(m => `<span class="lb-other" title="${esc(m.modeLabel)}">${m.mode === 'mixed' ? 'Mixed' : 'Unknown'} ${m.scored?.entry.score.toFixed(2) ?? '—'}</span>`).join('');
    return `<button class="lb-name" type="button" aria-expanded="${open}" aria-controls="${id}">
      ${icon('chevron-right')}<span><b>${esc(row.model)}</b><span class="lb-host">${host}</span>${showAdditional ? extra : ''}</span>
      <span class="lb-mobile-date">${esc(latest)}<small>${row.count} series</small></span></button>`;
}

function tableRow(row, index, modes, open, scope) {
    const id = 'lb-info-' + index;
    const details = ['off', 'on', 'mixed', 'unknown'].map(k => row.modes[k]).filter(Boolean);
    const otherOnly = modes.length === 2 && !row.modes.off && !row.modes.on;
    const cells = otherOnly
        ? `<td colspan="2" class="lb-alternate">${details.map(m => `<div class="lb-${m.mode}">${score(m, m.mode, scope)}</div>`).join('')}</td>`
        : modes.map(mode => `<td class="lb-${mode}">${score(row.modes[mode], mode, scope)}</td>`).join('');
    const latest = row.time ? dateLabel(new Date(row.time)) : 'No date';
    return `<tbody data-model-index="${index}">
        <tr class="lb-row"><th scope="row">${modelCell(row, id, open, latest, !otherOnly && modes.length > 1)}</th>${cells}
        <td class="lb-last">${esc(latest)}<small>${row.count} series</small></td></tr>
        <tr class="lb-expand" id="${id}"${open ? '' : ' hidden'}><td colspan="${modes.length + 2}">
          <div class="lb-info">${details.map(m => detail(m, !otherOnly && !modes.includes(m.mode))).join('')}</div>
        </td></tr>
    </tbody>`;
}

function column(key, label, glyph, state) {
    const active = state.sort === key;
    const direction = state.ascending ? 'ascending' : 'descending';
    return `<th scope="col" class="lb-${key}"${active ? ` aria-sort="${direction}"` : ''}><button type="button" data-lb-sort="${key}">
        ${glyph ? icon(glyph) : ''}${label}${icon(active ? (state.ascending ? 'arrow-up' : 'arrow-down') : 'sort')}</button></th>`;
}

// The index exports just the displayed measurements, with the provenance
// of each mode on a separate line. Ranks belong to the detailed series view.
export function modelExportRows(rows) {
    return rows.flatMap(row => ['off', 'on', 'mixed', 'unknown'].flatMap(k => {
        if ((row.modes.off?.selection?.focused || row.modes.on?.selection?.focused)
            && !row.modes[k]?.selection?.total) return [];
        const item = row.modes[k];
        if (!item) return [];
        const { group } = item.scored || item.observed;
        return [{ ...group, withinSeries: true, displayedRank: null, rankScope: '', history: [],
            selection: item.selection }];
    }));
}

export function renderTestedModels(container, series, options = {}) {
    const allRows = comparisonRows(series);
    let rows = allRows;
    const state = options.state || { sort: 'time', ascending: false, query: '', both: false };
    const single = options.mode && options.mode !== 'all' && Object.hasOwn(modeNames, options.mode);
    const modes = single ? [options.mode] : ['off', 'on'];
    if (state.sort === 'best' && single) state.sort = options.mode;
    const open = state.open || (state.open = new Set());
    container.hidden = false;
    const compact = options.controls?.querySelector('#filter-summary-value');
    const baseSummary = compact?.textContent;
    const expanded = options.controls?.querySelector('[data-lb-summary-scope]');
    const baseScope = expanded?.textContent;
    const scope = options.controls && wireRankingFilters(options.controls, allRows, state, () => draw());
    // Choosing a podium mode puts the table in that same order.
    const followPodium = mode => {
        Object.assign(state, { sort: mode, ascending: false });
        syncSort();
        draw();
    };
    const draw = () => {
        const focused = scope && (state.level || state.domain);
        if (scope) rankModels(allRows, state);
        let label = '';
        if (compact) {
            const subset = [state.level === 'core' ? 'Quick sample' : state.level === 'null' ? 'Unclassified'
                : state.level ? 'Level ' + state.level : '', state.domain && options.controls.querySelector('[data-lb-domain]')?.selectedOptions?.[0]?.textContent];
            label = subset.filter(Boolean).join(' · ');
            compact.textContent = focused ? baseSummary.replace('All levels', label) : baseSummary;
            if (expanded) expanded.textContent = focused ? label : baseScope;
        }
        if (options.controls) renderShowcase(options.controls, allRows, state, modes, focused ? label : '', followPodium);
        rows = focused ? allRows.filter(row => row.modes.on?.selection?.total || row.modes.off?.selection?.total) : allRows;
        const description = options.controls?.querySelector('[data-lb-explanation]');
        if (description && scope) description.textContent = (focused ? 'Mean per question' : 'Quality / 10')
            + (['time', 'model'].includes(state.sort) ? '' : ` · ${state.sort === 'best' ? 'Best score first' : 'By score'}, under ${PLACE_COVERAGE * 100}% graded last`)
            + (focused ? ' · Descriptive only. Role samples use catalog questions. Voice and patch execution are untested.'
                : ' · A lead requires matching settings, authoritative grading, full paired 95% intervals excluding zero against every complete peer and three seeds per control.');
        const overview = options.controls?.querySelector('#leaderboard-cohort-overview');
        if (overview) overview.hidden = Boolean(focused);
        const selected = visibleRows(rows, state, modes);
        const empty = focused && !rows.length ? 'No catalog questions match this difficulty and domain.'
            : rows.length ? 'Clear the search or change the mode selection.' : 'Try different filters.';
        const headers = modes.map(k => column(k, modeNames[k], { off: 'bolt', on: 'brain' }[k], state)).join('');
        const pairCount = options.controls?.querySelector('[data-lb-both] span');
        if (pairCount) pairCount.textContent = rows.filter(row => row.both).length;
        const summary = options.controls?.querySelector('[data-lb-count]');
        if (summary) summary.textContent = selected.length === rows.length
            ? `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}`
            : `${selected.length} of ${rows.length}`;
        const tools = options.controls?.querySelector('[data-lb-export]');
        if (tools) tools.disabled = !selected.length;
        container.innerHTML = selected.length ? `<table>
            <caption class="lb-sr">Scores out of ten for each model, host and reasoning setting. Each mode uses the widest eligible series, newest on a tie.</caption>
            <thead><tr>${column('model', 'Model &amp; host', null, state)}${headers}${column('time', 'Last tested', null, state)}</tr></thead>
            ${selected.map((r, i) => tableRow(r, i, modes, open.has(r.identity), scope ? state : {})).join('')}
          </table>` : `<div class="lb-empty">No matching results. ${empty}</div>`;
    };
    draw();
    if (!options.controls) return;
    const controls = options.controls;
    const mobileSort = controls.querySelector('[data-lb-mobile-sort]');
    mobileSort.innerHTML = [...(modes.length > 1 ? ['best'] : []), ...modes, 'time', 'model'].flatMap(k => {
        const label = k === 'best' ? 'Best score' : k === 'time' ? 'Last tested' : k === 'model' ? 'Model' : modeNames[k];
        return [false, true].map(asc => `<option value="${k}-${Number(asc)}">${label} ${asc ? '↑' : '↓'}</option>`);
    }).join('');
    const syncSort = () => { mobileSort.value = state.sort + '-' + Number(state.ascending); };
    syncSort();
    mobileSort.addEventListener('change', () => {
        const [key, asc] = mobileSort.value.split('-');
        state.sort = key;
        state.ascending = asc === '1';
        draw();
    });
    const search = controls.querySelector('[data-lb-search]');
    search.value = state.query;
    search.addEventListener('input', () => { state.query = search.value; draw(); });
    const both = controls.querySelector('[data-lb-both]');
    both.hidden = modes.length !== 2;
    both.setAttribute('aria-pressed', String(state.both));
    both.addEventListener('click', () => {
        state.both = !state.both;
        both.setAttribute('aria-pressed', String(state.both));
        draw();
    });
    controls.querySelector('[data-lb-export]').addEventListener('click', () => {
        downloadCsv(buildCsvFromGroups(modelExportRows(visibleRows(rows, state, modes))), csvFilename());
    });
    container.addEventListener('click', event => {
        const link = event.target.closest('[data-open-series]');
        if (link) {
            event.preventDefault();
            options.openSeries(link.dataset.openSeries);
            return;
        }
        const sort = event.target.closest('[data-lb-sort]');
        if (sort) {
            const field = sort.dataset.lbSort;
            state.ascending = state.sort === field ? !state.ascending : field === 'model';
            state.sort = field;
            syncSort();
            draw();
            container.querySelector(`[data-lb-sort="${field}"]`)?.focus({ preventScroll: true });
            return;
        }
        const tr = event.target.closest('.lb-row');
        if (!tr || event.target.closest('[data-completion]') || window.getSelection()?.toString()) return;
        const button = tr.querySelector('.lb-name');
        const row = visibleRows(rows, state, modes)[Number(tr.parentElement.dataset.modelIndex)];
        const expanded = !open.has(row.identity);
        if (expanded) open.add(row.identity);
        else open.delete(row.identity);
        button.setAttribute('aria-expanded', String(expanded));
        tr.nextElementSibling.hidden = !expanded;
    });
}
