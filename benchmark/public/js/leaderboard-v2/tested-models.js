import { evidenceHtml } from './paired-evidence.js';
// One entry per model, host and reasoning mode. Keep the latest
// eligible score, including zero, and its own date and protocol.
import { catalogProgressHtml } from './catalog-completion.js';
import { formatDate } from './cohort-history.js';
import { esc, reasonLabel } from './verdict.js';

export function testedModelRows(series) {
    const entries = new Map();
    for (const item of series) {
        for (const group of item.groups) {
            const entry = group.headline;
            const mode = item.reasoningMode || entry.reasoningMode || 'unknown';
            const pair = JSON.stringify([mode, group.model, group.host]);
            let row = entries.get(pair);
            if (!row) {
                row = {
                    model: group.model, host: group.hostName || group.host, seriesCount: 0,
                    mode, modeLabel: item.modeLabel || 'Unknown reasoning mode'
                };
                entries.set(pair, row);
            }
            row.seriesCount++;
            const measured = { entry, seriesKey: item.key, time: Date.parse(entry.latestTimestamp) || 0 };
            if (!row.latest || measured.time > row.latest.time) row.latest = measured;
            if (group.comparable && !entry.filtered && Number.isFinite(entry.score)
                && (!row.scored || measured.time > row.scored.time)) row.scored = measured;
        }
    }
    const order = ['on', 'off', 'mixed', 'unknown'];
    return [...entries.values()].sort((a, b) =>
        order.indexOf(a.mode) - order.indexOf(b.mode)
        || (b.scored?.entry.score ?? -Infinity) - (a.scored?.entry.score ?? -Infinity)
        || a.model.localeCompare(b.model) || (a.host || '').localeCompare(b.host || ''));
}

function testedRow(row) {
    const { entry, seriesKey } = row.scored || row.latest;
    const score = row.scored ? entry.score.toFixed(2) : '—';
    const margin = row.scored && Number.isFinite(entry.confidence) ? ` ±${entry.confidence.toFixed(2)}` : '';
    const version = entry.verdict?.scorerVersion;
    const seriesLabel = [formatDate(entry.latestTimestamp), version && `scorer ${version}`].filter(Boolean).join(' · ');
    const progress = entry.catalogProgress ? catalogProgressHtml(entry) : '';
    const diagnostics = entry.jsonDiagnostics || entry.pairedComparison || entry.unresolvedPeers
        ? evidenceHtml(entry, { compact: true }) : '';
    const evidence = [];
    if (row.scored) {
        if (!progress) evidence.push(entry.promptCoverage ? `${entry.promptCoverage.covered} prompts` : `${entry.testCount} scored results`);
        if (!entry.fullScopeEligible) evidence.push('partial coverage');
        if (!entry.verdict?.authoritative) {
            evidence.push('provisional', ...(entry.verdict?.authorityReasons || []).map(reasonLabel));
        }
    } else {
        evidence.push(reasonLabel(entry.filterReason || entry.verdict?.reasons?.[0] || 'no_score'));
    }
    return `<tr><th scope="row">${esc(row.model)}<small>${esc(row.host || 'Unknown host')}${row.latest.entry.host_available === false ? ' · unavailable' : ''}</small></th>
        <td><strong>${score}</strong>${margin ? `<small>${margin}</small>` : ''}</td>
        <td><a href="#cb-series-${esc(encodeURIComponent(seriesKey))}">${esc(seriesLabel || 'View series')}</a>
        <small>${row.seriesCount} series</small></td>
        <td>${progress}${diagnostics}${esc(evidence.join(' · '))}</td></tr>`;
}

export function renderTestedModels(container, series) {
    if (!container) return;
    const rows = Array.isArray(series) ? testedModelRows(series) : [];
    container.hidden = rows.length === 0;
    if (container.hidden) {
        container.replaceChildren();
        return;
    }
    const byMode = new Map();
    for (const row of rows) {
        if (!byMode.has(row.mode)) byMode.set(row.mode, []);
        byMode.get(row.mode).push(row);
    }
    container.innerHTML = `<h2>All tested models</h2>
        <p>Each mode shows the latest scored series per model and host. Scores across different series are for reference.</p>
        ${[...byMode.values()].map(section => `<h3>${esc(section[0].modeLabel)}</h3>
        <div class="cb-tested-scroll"><table><thead><tr><th scope="col">Model and host</th>
        <th scope="col">Score / 10</th><th scope="col">Test series</th><th scope="col">Evidence</th></tr></thead>
        <tbody>${section.map(testedRow).join('')}</tbody></table></div>`).join('')}`;
}
