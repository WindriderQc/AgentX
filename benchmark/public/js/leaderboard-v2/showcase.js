// showcase.js — the visual side of the Models view: the top three, the
// category map and the speed charts. It draws the runs the model table already
// selected and follows the same level and domain filters. A place orders
// displayed scores. It is never the paired lead decided in ranking-view.js.
import { esc } from './verdict.js';
import { scoreColor } from '../components/score-color.js';
import { heatCell } from '../components/heat-scale.js';
import { speedometer } from './unified-board.js';
import { fieldStats, laneChips, laneStrip, scoreGauge } from './podium.js';
import { CATEGORY_KEYS, BENCHMARK_CATEGORY_META } from '../benchmark-categories.js';

// A short run can score high on a handful of questions, so it takes no place.
export const PLACE_COVERAGE = 0.9;

const MODE = {
    off: { label: 'Reasoning off', icon: 'bolt' },
    on: { label: 'Reasoning on', icon: 'brain' },
    mixed: { label: 'Mixed reasoning', icon: 'shuffle' },
    unknown: { label: 'Unknown mode', icon: 'question' }
};
const PLACES = [
    { medal: '🥇', label: '1st', tone: 'gold', accent: '#ffd54f' },
    { medal: '🥈', label: '2nd', tone: 'silver', accent: '#cfcfcf' },
    { medal: '🥉', label: '3rd', tone: 'bronze', accent: '#cd7f32' }
];
const icon = name => `<i class="fas fa-${name}" aria-hidden="true"></i>`;
const finite = value => (Number.isFinite(value) ? value : null);
const seconds = ms => (ms / 1000).toFixed(1) + ' s';
// Equal on screen means equal here: both compare at two decimals.
const shown = score => Math.round(score * 100);

/**
 * Category scores on 0-10 for one entry. The whole catalog uses the server's
 * averages. A focused table uses the per-question means of the selected level.
 */
export function categoryProfile(entry, { level = '', domain = '' } = {}) {
    const cells = entry?.rankingCells;
    const focused = Boolean(level || domain) && cells?.length;
    return Object.fromEntries(CATEGORY_KEYS.map(key => {
        if (!focused) return [key, finite(entry?.categoryScores?.[key])];
        const core = level === 'core';
        let sum = 0, covered = 0;
        for (const cell of cells) {
            if (cell.category !== key || (level && !core && String(cell.level) !== level)) continue;
            sum += (core ? cell.coreSum : cell.sum) || 0;
            covered += (core ? cell.coreCovered : cell.covered) || 0;
        }
        return [key, covered ? sum / covered : null];
    }));
}

/** Small bar profile for a table cell: one bar per category, named on hover. */
export function categoryStrip(entry, scope) {
    const profile = categoryProfile(entry, scope);
    if (CATEGORY_KEYS.every(key => profile[key] === null)) return '';
    const name = key => BENCHMARK_CATEGORY_META[key].label;
    const text = key => `${name(key)} ${profile[key] === null ? 'not tested' : profile[key].toFixed(1)}`;
    return `<span class="lb-strip" role="img" aria-label="Category scores: ${esc(CATEGORY_KEYS.map(text).join(', '))}">${
        CATEGORY_KEYS.map(key => `<span title="${esc(text(key))}">${profile[key] === null ? ''
            : `<i style="height:${Math.max(6, profile[key] * 10).toFixed(0)}%;background:${scoreColor(profile[key])}"></i>`}</span>`).join('')
    }</span>`;
}

/**
 * Where one mode of a table row stands: its displayed score, its share of the
 * questions and whether that share is enough to take a place.
 */
export function runStanding(item) {
    const entry = item?.scored?.entry;
    if (!entry) return null;
    const view = item.selection?.focused ? item.selection : null;
    const score = finite(view ? view.score : entry.score);
    if (score === null) return null;
    const counts = view || entry.catalogProgress;
    const share = counts?.total ? counts.covered / counts.total : (entry.fullScopeEligible ? 1 : 0);
    return {
        entry, view, score, share, covered: counts?.covered, total: counts?.total,
        eligible: share >= PLACE_COVERAGE && !view?.missingDomains?.length
    };
}

/**
 * The one order the podium and the table share. Runs that can take a place
 * come first, then the higher displayed score, then the fuller run. Only the
 * score follows the sort direction. A missing score is always last.
 */
export function compareStandings(a, b, ascending = false) {
    if (!a || !b) return a ? -1 : b ? 1 : 0;
    const byScore = shown(a.score) - shown(b.score);
    return b.eligible - a.eligible || (ascending ? byScore : -byScore) || b.share - a.share;
}

/** Every scored run behind the table, best first, with its share of the questions. */
export function scoredRuns(rows, modes, scope = {}) {
    const runs = [];
    for (const row of rows) {
        for (const mode of modes) {
            const standing = runStanding(row.modes[mode]);
            if (!standing) continue;
            const { entry, view, score, share, covered, total, eligible } = standing;
            runs.push({
                identity: row.identity, model: row.model, host: row.host, mode, entry, score, share, covered, total,
                // The overall interval says nothing about a subset of questions.
                margin: view ? null : finite(entry.confidence),
                profile: categoryProfile(entry, scope),
                eligible
            });
        }
    }
    return runs.sort((a, b) => shown(b.score) - shown(a.score) || b.share - a.share
        || a.model.localeCompare(b.model) || (a.host || '').localeCompare(b.host || ''));
}

/** One run per model and host (its better mode), placed by displayed score. */
export function topRuns(runs) {
    const seen = new Set();
    const placed = runs.filter(run => run.eligible && !seen.has(run.identity) && seen.add(run.identity));
    return placed.map(run => ({ ...run, place: 1 + placed.filter(other => shown(other.score) > shown(run.score)).length }));
}

// The podium pieces read the server's 0-100 fields.
function podiumEntry(run) {
    const { successRate, categoryEvidence, voice } = run.entry;
    return {
        generalistScore: run.score * 10, successRate, categoryEvidence, voice,
        categoryAverages: Object.fromEntries(CATEGORY_KEYS.map(key => [key, run.profile[key] === null ? null : run.profile[key] * 10]))
    };
}

const modeChip = mode => `<span class="lbv-mode lb-${mode}">${icon(MODE[mode].icon)} ${MODE[mode].label}</span>`;

function gauge(run, ceiling) {
    const speed = finite(run.entry.tokPerSec);
    return speed === null ? '<span class="lbv-none">No speed data</span>'
        : `<span class="lbv-dial" title="Output tokens per second over the whole request">${speedometer(speed, ceiling, { unit: 'tok/s', size: 96 })}</span>`;
}

function card(run, field, ceiling) {
    const place = PLACES[run.place - 1];
    const entry = podiumEntry(run);
    const latency = finite(run.entry.avgLatency);
    const gone = run.entry.host_available === false ? ' · Unavailable' : '';
    return `<article class="r-pod ${place.tone}" style="--pod-accent:${place.accent}" aria-label="${place.label}: ${esc(run.model)}">
        <div class="pod-accent-bar"></div>
        <div class="pod-header">
            <span class="r-pod-medal" aria-hidden="true">${place.medal}</span>
            <span class="r-pod-label">${place.label}</span>${modeChip(run.mode)}
        </div>
        <div class="pod-topline">
            <div class="pod-gauge-wrap">${scoreGauge(run.score, scoreColor(run.score), field.genMax)}</div>
            <div class="pod-id">
                <h3 class="r-pod-name">${esc(run.model)}</h3>
                <div class="r-pod-host">${icon('server')} ${esc(run.host || 'Unknown host')}${gone}</div>
            </div>
        </div>
        ${laneStrip(entry, field)}
        ${laneChips(entry)}
        <div class="pod-div"></div>
        <div class="lbv-perf">${gauge(run, ceiling)}
            <dl>
                <div><dt>Mean answer</dt><dd>${latency === null ? '—' : seconds(latency)}</dd></div>
                <div><dt>Margin</dt><dd>${run.margin === null ? '—' : '±' + run.margin.toFixed(2)}</dd></div>
                <div><dt>Questions</dt><dd>${run.total ? `${run.covered}/${run.total}` : esc(run.entry.testCount)}</dd></div>
            </dl>
        </div>
        <div class="pod-stage" aria-hidden="true"><b>${run.place}</b></div>
    </article>`;
}

const percent = share => (share > 0 && share < 0.01 ? '<1' : Math.floor(share * 100)) + '%';

function openPlace(index, next) {
    const place = PLACES[index];
    return `<article class="r-pod lbv-open ${place.tone}" style="--pod-accent:${place.accent}">
        <span class="r-pod-label">${place.label} place open</span>
        ${next ? `<p>Next in line<b>${esc(next.model)}</b>${modeChip(next.mode)}</p>
            <progress max="1" value="${next.share}" aria-label="Questions graded"></progress>
            <small>${percent(next.share)} of the questions graded</small>` : '<p>Run another model to fill it.</p>'}
        <div class="pod-stage" aria-hidden="true"><b>${index + 1}</b></div>
    </article>`;
}

function podiumHtml(runs, scopeLabel, choices, active) {
    const placed = topRuns(runs);
    const top = placed.slice(0, 3);
    const onStage = new Set(placed.map(run => run.identity));
    const waiting = runs.filter(run => !run.eligible);
    // The fullest unfinished run of each model that has no place yet.
    const queue = [...waiting].filter(run => !onStage.has(run.identity)).sort((a, b) => b.share - a.share)
        .filter((run, i, all) => all.findIndex(other => other.identity === run.identity) === i);
    const field = fieldStats(top.map(podiumEntry));
    const ceiling = speedCeiling(runs);
    const cards = [0, 1, 2].map(i => (top[i] ? card(top[i], field, ceiling) : openPlace(i, queue[i - top.length])));
    const tied = placed.slice(3).filter(run => top[2] && run.place === top[2].place).length;
    const notes = [
        `Placed by score among runs with at least ${PLACE_COVERAGE * 100}% of the questions graded.`,
        'Test settings can differ, so the order is not a proven lead.',
        tied ? `${tied} more ${tied === 1 ? 'model shares' : 'models share'} the last score shown.` : '',
        waiting.length ? `Not placed yet: ${waiting.map(run => `${esc(run.model)} · ${MODE[run.mode].label.toLowerCase()} (${percent(run.share)})`).join(', ')}.` : ''
    ];
    return `<div class="lbv-head">
            <h2>${icon('trophy')} Top models${scopeLabel ? ` <span>· ${esc(scopeLabel)}</span>` : ''}</h2>
            ${choices.length > 1 ? `<div class="lb-views" role="group" aria-label="Podium reasoning mode">${choices.map(([key, label]) =>
                `<button type="button" data-top-mode="${key}" aria-pressed="${key === active}">${label}</button>`).join('')}</div>` : ''}
        </div>
        <div class="r-podium">${[cards[1], cards[0], cards[2]].join('')}</div>
        <p class="lbv-note">${notes.filter(Boolean).join(' ')}</p>`;
}

const speedCeiling = runs => Math.max(100, Math.ceil(Math.max(0, ...runs.map(run => finite(run.entry.tokPerSec) ?? 0)) / 50) * 50);
const runName = run => `<b>${esc(run.model)}</b><small>${esc(run.host || 'Unknown host')} ${modeChip(run.mode)}</small>`;

function mapHtml(runs, focused) {
    const best = Object.fromEntries(CATEGORY_KEYS.map(key => {
        const values = runs.map(run => run.profile[key]).filter(value => value !== null);
        return [key, values.length > 1 ? Math.max(...values).toFixed(1) : null];
    }));
    return `<section class="lbv-panel" aria-labelledby="lbv-map-title">
        <h2 id="lbv-map-title">${icon('table-cells')} Category map</h2>
        <div class="lbv-scroll"><table class="heatgrid lbv-map">
            <thead><tr><th scope="col">Run</th>${CATEGORY_KEYS.map(key => {
                const meta = BENCHMARK_CATEGORY_META[key];
                return `<th scope="col" title="${esc(meta.label)}"><i class="fas ${esc(meta.faIcon)}" style="color:${esc(meta.color)}" aria-hidden="true"></i><span>${esc(meta.label)}</span></th>`;
            }).join('')}<th scope="col">Score</th></tr></thead>
            <tbody>${runs.map(run => `<tr><th scope="row">${runName(run)}</th>${CATEGORY_KEYS.map(key => {
                const value = run.profile[key];
                return `<td>${value === null ? '<div class="hm lbv-empty" title="Not tested">—</div>'
                    : heatCell(value, { best: value.toFixed(1) === best[key] })}</td>`;
            }).join('')}<td class="lbv-total">${run.score.toFixed(2)}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="lbv-note"><span class="lbv-dot" aria-hidden="true"></span> Best score in the category.${focused ? ' Plain average per question in this selection.'
            : ' Values follow the scoring profile, which corrects each category the same way for every model. A level or domain filter shows plain averages per question.'}</p>
    </section>`;
}

function bar(value, max, text, best) {
    if (value === null) return '<div class="lbv-bar lbv-none">No data</div>';
    return `<div class="lbv-bar"><span class="lbv-track"><i style="width:${Math.max(1, value / max * 100).toFixed(1)}%"></i></span><b>${text}</b>${best ? `<em>${best}</em>` : ''}</div>`;
}

function speedHtml(runs) {
    const speeds = runs.map(run => finite(run.entry.tokPerSec));
    const waits = runs.map(run => finite(run.entry.avgLatency));
    const known = list => list.filter(value => value !== null);
    const fastest = Math.max(...known(speeds)), quickest = Math.min(...known(waits));
    const maxSpeed = Math.max(1, ...known(speeds)), maxWait = Math.max(1, ...known(waits));
    const several = runs.length > 1;
    const order = runs.map((run, i) => i).sort((a, b) => (speeds[b] ?? -1) - (speeds[a] ?? -1));
    return `<section class="lbv-panel" aria-labelledby="lbv-speed-title">
        <h2 id="lbv-speed-title">${icon('gauge-high')} Performance</h2>
        <table class="lbv-speed">
            <thead><tr><th scope="col">Run</th><th scope="col">Speed · tok/s<small>longer is better</small></th><th scope="col">Mean answer time<small>shorter is better</small></th></tr></thead>
            <tbody>${order.map(i => `<tr class="lb-${runs[i].mode}"><th scope="row">${runName(runs[i])}</th>
                <td data-label="Speed · tok/s">${bar(speeds[i], maxSpeed, speeds[i]?.toFixed(1), several && speeds[i] === fastest && 'Fastest')}</td>
                <td data-label="Mean answer time">${bar(waits[i], maxWait, waits[i] === null ? '' : seconds(waits[i]), several && waits[i] === quickest && 'Quickest')}</td></tr>`).join('')}</tbody>
        </table>
        <p class="lbv-note">Measured on every scored answer of the run, whatever the filter. Host and settings count as much as the model.</p>
    </section>`;
}

/**
 * Draw the podium above the table and the charts below it. The table redraws
 * on every search keystroke, so nothing happens here unless the scope changed.
 */
export function renderShowcase(main, rows, state, modes, scopeLabel = '', onMode = null) {
    const tops = main.querySelector('#lb-tops');
    const charts = main.querySelector('#lb-charts');
    if (!tops || !charts) return;
    const choices = modes.length > 1 ? [['best', 'Best of both'], ...modes.map(mode => [mode, MODE[mode].label])] : [];
    const active = choices.some(([key]) => key === state.topMode) ? state.topMode : 'best';
    const key = JSON.stringify([state.level || '', state.domain || '', active]);
    if (tops.dataset.scope === key) return;
    tops.dataset.scope = key;
    const all = scoredRuns(rows, modes, state);
    const runs = active === 'best' ? all : all.filter(run => run.mode === active);
    const charted = all.filter(run => run.eligible);
    tops.hidden = !all.length;
    charts.hidden = !charted.length;
    tops.innerHTML = all.length ? podiumHtml(runs, scopeLabel, choices, active) : '';
    charts.innerHTML = charted.length ? mapHtml(charted, Boolean(state.level || state.domain)) + speedHtml(charted) : '';
    tops.querySelectorAll('[data-top-mode]').forEach(button => button.addEventListener('click', () => {
        state.topMode = button.dataset.topMode;
        // The table reorders with the podium. Its redraw comes back through here.
        if (onMode) onMode(state.topMode);
        else renderShowcase(main, rows, state, modes, scopeLabel);
        tops.querySelector(`[data-top-mode="${state.topMode}"]`)?.focus({ preventScroll: true });
    }));
}
