import { fetchGradeReplays } from './api.js';
import { esc, shortCohort } from './verdict.js';
import { REASONING_LABELS } from './comparison-series.js';

const isScore = value => Number.isFinite(value) && value >= 0 && value <= 10;
const score = value => isScore(value) ? value.toFixed(2) : '—';
const mode = think => REASONING_LABELS[think === true ? 'on' : think === false ? 'off' : 'unknown'];

// A mean belongs to one pair of series. Different local series can share
// different subsets of the same cloud run, so each has its own cloud mean.
function pairedMeans(items) {
    if (!Array.isArray(items) || !items.length) return null;
    const ids = new Set();
    let local = 0;
    let cloud = 0;
    for (const item of items) {
        if (!item?.promptId || ids.has(item.promptId)
            || !isScore(item.qualityScore) || !isScore(item.anchorScore)) return null;
        ids.add(item.promptId);
        local += item.qualityScore;
        cloud += item.anchorScore;
    }
    return { local: local / ids.size, cloud: cloud / ids.size, count: ids.size };
}

function batchLink(id, label) {
    return typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id)
        ? `<a href="/benchmark/results-explorer?batchId=${id}">${label}</a>`
        : label;
}

function historyRow(item) {
    return `<tr>
        <td data-label="Question">${batchLink(item.batchId, esc(item.name || item.promptId))}</td>
        <td data-label="Original">${score(item.originalScore)}</td>
        <td data-label="Regraded">${score(item.qualityScore)}</td>
        <td data-label="Cloud">${batchLink(item.anchorBatchId, score(item.anchorScore))}</td>
    </tr>`;
}

function seriesDetails(row, names) {
    const means = pairedMeans(row?.items);
    if (!means || !row.model || !Number.isSafeInteger(row.graded) || row.graded < means.count) return '';
    return `<details class="lb-regrade">
        <summary>
            <span><strong>${esc(row.model)}</strong>
            <small>${esc(names[row.host] || row.host)} · ${mode(row.think)}</small></span>
            <span>${means.count} shared<small>${row.graded} regraded</small></span>
            <span>${score(means.local)}<small>Regraded</small></span>
            <span>${score(means.cloud)}<small>Cloud</small></span>
        </summary>
        <div class="lb-regrade-questions">
            <table class="cb-history-table">
                <caption>Series ${esc(shortCohort(row.cohort))} · Open a question for the original batch or a cloud score for the matching batch.</caption>
                <thead><tr><th scope="col">Question</th><th scope="col">Original</th><th scope="col">Regraded</th><th scope="col">Cloud</th></tr></thead>
                <tbody>${row.items.map(historyRow).join('')}</tbody>
            </table>
        </div>
    </details>`;
}

export async function loadGradeReplays(container, { includeCloud, mode: filter, level, scoreAxis, selectedHost, hostNameMap }) {
    if (!container || !includeCloud || scoreAxis !== 'quality' || level !== 'all' || filter !== 'all' || selectedHost) return;
    try {
        const response = await fetchGradeReplays();
        const { anchor, rows, scorerVersion, judgeModel } = response?.data || {};
        if (response?.status !== 'success' || !anchor?.model || !Array.isArray(rows)) return;
        const details = rows.map(row => seriesDetails(row, hostNameMap || {})).join('');
        if (!details) return;
        container.innerHTML = `<details class="r-cohort-lab lb-regrades">
            <summary>
                <span><i class="fas fa-scale-balanced" aria-hidden="true"></i> Regraded answers vs ${esc(anchor.model)}</span>
                <small>Cloud · ${mode(anchor.think)} · ${esc(anchor.count)} question${anchor.count === 1 ? '' : 's'}</small>
            </summary>
            <div class="r-cohort-lab-body">
                <p>Scorer ${esc(scorerVersion)} · Judge ${esc(judgeModel)} · Cloud series ${esc(shortCohort(anchor.cohort))}</p>
                <p>Each pair shows mean quality out of 10 on its shared questions across all levels. The original scores stay in the leaderboard.</p>
                ${details}
            </div>
        </details>`;
        container.hidden = false;
    } catch (error) {
        console.warn('[leaderboard] regraded answers unavailable', error.message);
    }
}
