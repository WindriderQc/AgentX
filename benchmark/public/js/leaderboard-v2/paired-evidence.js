import { esc } from './verdict.js';

const signed = x => (x > 0 ? '+' : '') + x.toFixed(2);
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(2) + ' s' : '—';

function duel(pair, opponent, label, missing, entryLabel) {
    const { candidate, reference, fixedPrompts, questions, reversals, unequalCounts } = pair.details;
    const cost = candidate.meanMs != null || reference.meanMs != null
        ? `<div class="cb-duel-metric"><span>Mean generation time</span><b>${seconds(candidate.meanMs)} / ${seconds(reference.meanMs)}</b></div>` : '';
    const repeats = candidate.repeated || reference.repeated
        ? `<div class="cb-duel-metric"><span>Repeated questions</span><b>${candidate.repeated} / ${reference.repeated}</b></div>
           <div class="cb-duel-metric"><span>With varying grades</span><b>${candidate.varied} / ${reference.varied}</b></div>`
        : '<small>One attempt per question. Run-to-run variation is unknown.</small>';
    const influence = questions?.length ? `<h4>Most influential questions</h4>
        <small>Remove one question at a time, including all its attempts. ${pair.gap === 0 ? 'The two overall scores are equal.' : `The gap changes sign in ${reversals} of ${pair.prompts} checks.`}</small>
        <ol>${questions.map(q => `<li>
            <div><b>${esc(q.name)}</b><small>${esc(q.category)} · Level ${esc(q.level)}</small></div>
            <div>${q.candidate.toFixed(1)} / ${q.reference.toFixed(1)}<small>Gap without it ${signed(q.without)}</small></div>
        </li>`).join('')}</ol>` : '';
    const guidance = pair.sameSeries
        ? (pair.unresolved && missing > 0
            ? 'Check coverage and complete any missing questions on both sides first.'
            : 'Use fresh seeds on the same preselected questions on both sides to assess repeatability.')
        : 'Compare under matching settings before drawing a conclusion.';
    return `<details class="cb-duel">
        <summary>View duel · ${label} (${signed(pair.gap)})</summary>
        <div class="cb-duel-body">
          <b>${esc(entryLabel)} vs ${esc(opponent)}</b>
          <small>${pair.sameSeries ? 'Same series' : 'Different series · descriptive only'} · Values follow this order.</small>
          <div class="cb-duel-metric"><span>Quality gap · 95% interval</span><b>${signed(pair.low)} to ${signed(pair.high)}</b></div>
          <div>${pair.prompts} shared prompts · ${pair.wins} wins · ${pair.ties} draws · ${pair.losses} losses</div>
          ${cost}${repeats}
          ${unequalCounts ? `<small>Attempt counts differ on ${unequalCounts} questions. The score keeps the original weights.</small>` : ''}
          ${influence}
          <small>${pair.draws} paired draws by category and level measure sensitivity to question selection only.${fixedPrompts ? ' ' + fixedPrompts + (fixedPrompts === 1 ? ' question has' : ' questions have') + ' no alternative in the same group.' : ''} Timing includes scored attempts and counted budget failures, excluding judging.</small>
          <div class="cb-duel-next">${guidance}</div>
        </div>
    </details>`;
}

export function evidenceHtml(entry, { compact = false, generalist = true } = {}) {
    const json = entry.jsonDiagnostics;
    const pair = generalist && entry.pairedComparison;
    const items = [];
    if (entry.budgetFailures > 0) {
        items.push(`<span><strong>${esc(entry.budgetFailures)} × 0</strong> · Output limit reached without a final answer.
            <small>Counts toward quality and catalog completion. Speed uses graded answers only.</small></span>`);
    }
    if (json?.total > 0) {
        const note = 'Scored attempts with JSON references in this view, including repeats. Content can be correct inside Markdown. Raw format requires standalone JSON and the requested layout or keys when specified.';
        const recovered = json.contentOnly ? `<small>${esc(json.contentOnly)} matched the expected content but missed the format.</small>` : '';
        items.push(`<span title="${note}">JSON content <b>${esc(json.contentCorrect)}/${esc(json.total)}</b> · Raw JSON format <b>${esc(json.formatCompliant)}/${esc(json.total)}</b>${recovered}</span>`);
    }
    if (generalist && entry.unresolvedPeers > 0) {
        items.push(`<strong>No clear lead over ${esc(entry.unresolvedPeers)} ${entry.unresolvedPeers === 1 ? 'opponent' : 'opponents'}</strong>`);
    }
    if (pair?.reference && [pair.gap, pair.low, pair.high].every(Number.isFinite)) {
        const ref = pair.reference;
        const label = pair.unresolved ? 'No clear gap' : 'Paired score gap';
        const opponent = `${ref.model} · ${ref.hostName || ref.host}`;
        if (pair.details) items.push(duel(pair, opponent, label, entry.catalogProgress?.missing, entry.model || 'This model'));
        else {
            const comparison = pair.sameSeries ? 'Same series' : 'Different series · descriptive only';
            items.push(`<span><strong>${label}</strong> · ${signed(pair.gap)} vs ${esc(opponent)} · 95% interval ${signed(pair.low)} to ${signed(pair.high)}
                <small>${comparison} · ${pair.prompts} shared prompts · ${pair.wins} wins · ${pair.ties} draws · ${pair.losses} losses</small></span>`);
        }
    }
    return items.length ? `<div class="cb-paired${compact ? ' cb-paired-compact' : ''}">${items.join('')}</div>` : '';
}
