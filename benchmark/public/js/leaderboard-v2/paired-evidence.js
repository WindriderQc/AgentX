import { esc } from './verdict.js';

const signed = x => (x > 0 ? '+' : '') + x.toFixed(2);

export function evidenceHtml(entry, { compact = false, generalist = true } = {}) {
    const json = entry.jsonDiagnostics;
    const pair = generalist && entry.pairedComparison;
    const items = [];
    if (entry.budgetFailures > 0) {
        items.push(`<span><strong>${esc(entry.budgetFailures)} × 0</strong> · Output limit reached without a final answer.
            <small>Counts toward quality. Coverage and speed use graded answers only.</small></span>`);
    }
    if (json?.total > 0) {
        const note = 'Scored attempts with JSON references in this view, including repeats. Content can be correct inside Markdown. Raw format requires standalone JSON and the requested layout or keys when specified.';
        items.push(`<span title="${note}">JSON content <b>${esc(json.contentCorrect)}/${esc(json.total)}</b> · Raw JSON format <b>${esc(json.formatCompliant)}/${esc(json.total)}</b></span>`);
    }
    if (generalist && entry.unresolvedPeers > 0) {
        items.push(`<strong>No clear lead over ${esc(entry.unresolvedPeers)} ${entry.unresolvedPeers === 1 ? 'opponent' : 'opponents'}</strong>`);
    }
    if (pair?.reference && [pair.gap, pair.low, pair.high].every(Number.isFinite)) {
        const ref = pair.reference;
        const label = pair.unresolved ? (pair.sameSeries ? 'Statistical tie' : 'No clear gap') : 'Paired score gap';
        const interval = `95% interval ${signed(pair.low)} to ${signed(pair.high)}`;
        const detail = `${pair.prompts} shared prompts · ${pair.wins} wins · ${pair.ties} draws · ${pair.losses} losses`;
        const comparison = pair.sameSeries ? 'Same series' : 'Different series · descriptive only';
        const method = `${pair.draws} paired draws by category and level. The interval measures sensitivity to question selection. An interval containing zero gives no clear lead.`;
        const opponent = `${ref.model} · ${ref.hostName || ref.host}`;
        items.push(`<span title="${esc(method)}"><strong>${label}</strong> · ${signed(pair.gap)} vs ${esc(opponent)} · ${interval}
            <small>${comparison} · ${esc(detail)}</small></span>`);
    }
    return items.length ? `<div class="cb-paired${compact ? ' cb-paired-compact' : ''}">${items.join('')}</div>` : '';
}
