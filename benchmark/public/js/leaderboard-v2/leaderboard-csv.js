// leaderboard-csv.js — export the displayed groups (headline + history) as CSV.

import { authorityReasons, describeHeadline, describeHistoryRow, isAuthoritative, verdictReasons } from './verdict.js';
import { formatDate } from './cohort-history.js';
import { CATEGORY_KEYS } from '../benchmark-categories.js';
import { csvCell } from '../csv-cell.js';

const CATS = CATEGORY_KEYS;

// `rank` is the rank the screen showed (generalist: the server rank; a
// category: the position by that category), `rankScope` says which, and
// `serverRank` is the server's generalist rank whatever the screen showed.
export const CSV_HEADERS = [
    'rowKind', 'rank', 'rankScope', 'serverRank', 'comparable', 'verdictReasons', 'authoritative', 'graderStatus', 'graderCauses', 'headlineOrHistoryReason', 'model', 'host', 'hostName',
    'provider', 'tier', 'harness', 'harnessVersion', 'qualityCohortFingerprint', 'judgeModel', 'scorerVersions',
    'contexts', 'firstResult', 'lastResult', 'results', 'score', 'qualityRaw', 'coveragePenalty', 'difficultyPenalty',
    'evidencePenalty', 'coveragePercent', 'fullScope', 'meanAxisScore', 'meanAxisField',
    'tokPerSecTotal', 'tokPerSecGeneration', 'latencyMeanMs', 'latencyP95Ms', 'ttftMeasuredMs', 'ttftHostBaselineMs',
    'successes', 'attempts', 'infraErrors', 'successRate', 'providerCostUsd',
    ...CATS
];

function countsText(map) {
    return Object.entries(map || {}).map(([key, count]) => `${key}:${count}`).join(' ');
}

function fixed(value, digits) {
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? '' : Number(value).toFixed(digits);
}

function rowValues(entry, group, kind) {
    const parts = entry.scoreParts || null;
    const attempts = entry.attempts || entry.successRateDetail || null;
    const headline = kind === 'headline';
    return [
        kind,
        headline && group.comparable ? ('displayedRank' in group ? group.displayedRank ?? '' : group.rank ?? '') : '',
        headline ? (group.rankScope || 'generalist') : '',
        headline && group.comparable && group.rank != null ? group.rank : '',
        headline ? group.comparable : false,
        verdictReasons(entry).join(' '),
        headline ? isAuthoritative(entry) : false,
        entry.graderQualification?.status || 'unknown',
        [...authorityReasons(entry), ...(entry.graderQualification?.causes || [])].join(' '),
        headline ? describeHeadline(group) : describeHistoryRow(entry),
        entry.model || '',
        entry.host || '',
        entry.hostName || group.hostName || '',
        entry.provider || 'ollama',
        entry.tier || 'local',
        entry.harness?.name || '',
        entry.harness?.version || '',
        entry.qualityCohortFingerprint || '',
        entry.judgeModel || '',
        countsText(entry.scorerVersions),
        countsText(entry.contextCounts),
        formatDate(entry.earliestTimestamp) || '',
        formatDate(entry.latestTimestamp) || '',
        entry.resultCount ?? entry.testCount ?? '',
        parts ? fixed(parts.score, 3) : '',
        parts ? fixed(parts.quality, 3) : '',
        parts ? fixed(parts.coverage, 3) : '',
        parts ? fixed(parts.difficulty, 3) : '',
        parts ? fixed(parts.evidence, 3) : '',
        entry.coverage ?? '',
        entry.fullScopeEligible === true,
        entry.cohortScore ? fixed(entry.cohortScore.mean10, 3) : '',
        entry.cohortScore?.field || '',
        entry.tokPerSec ?? '',
        entry.tokPerSecGen ?? '',
        entry.avgLatency ?? '',
        entry.p95Latency ?? '',
        entry.benchmarkTtft ?? '',
        entry.hostTtft ?? '',
        attempts?.successes ?? '',
        attempts?.attempts ?? '',
        attempts?.infraErrors ?? '',
        attempts?.successRate ?? entry.successRate ?? '',
        (entry.tier || 'local') === 'local' ? '' : Number(entry.providerCostNanodollars || 0) / 1e9,
        ...CATS.map(cat => (entry.categoryScores?.[cat] != null ? Number(entry.categoryScores[cat]).toFixed(2) : ''))
    ];
}

const diagnosticColumns = ['jsonAttempts', 'jsonContentCorrect', 'jsonRawFormat', 'pairedReference',
    'pairedReferenceHost', 'pairedSeries', 'pairedPrompts', 'gap', 'gap95Low', 'gap95High', 'unresolved',
    'budgetFailures', 'outputTokenLimit', 'contextWindow',
    'catalogCovered', 'catalogTotal', 'budgetOnlyQuestions', 'coreCovered', 'coreTotal',
    'rankingLevelVersion', 'levelSelection', 'domainSelection', 'selectionCovered', 'selectionTotal',
    'meanLevelCoveragePercent', 'selectionScore', 'descriptivePosition', 'comparisonStatus'];

function diagnosticValues(row, selection) {
    const p = row.catalogProgress;
    const json = row.jsonDiagnostics;
    const pair = row.pairedComparison;
    return [json?.total, json?.contentCorrect, json?.formatCompliant, pair?.reference?.model, pair?.reference?.host,
        pair?.reference?.cohort, pair?.prompts, pair?.gap, pair?.low, pair?.high, pair?.unresolved,
        row.budgetFailures, row.executionBudget?.output, row.executionBudget?.context,
        p?.covered, p?.total, p?.budgetOnly, p?.core?.covered, p?.core?.total, p?.version,
        selection?.level, selection?.domain, selection?.covered, selection?.total,
        selection && fixed(selection.coverage * 100, 2), selection && fixed(selection.score, 2), selection?.position, selection?.status].map(v => v ?? '');
}

/** One line per headline and per history row, in display order. */
export function buildCsvFromGroups(groups) {
    const series = (groups || []).some(group => group.withinSeries);
    const headers = series ? [...CSV_HEADERS, ...diagnosticColumns, 'reasoningMode', 'tiedWithRank'] : CSV_HEADERS;
    const lines = [headers.join(',')];
    for (const group of groups || []) {
        const values = rowValues(group.headline, group, 'headline');
        if (series) values.push(...diagnosticValues(group.headline, group.selection), group.headline.reasoningMode || 'unknown', group.tie?.withRank ?? '');
        lines.push(values.map(value => csvCell(value)).join(','));
        for (const row of group.history || []) {
            const history = rowValues(row, group, 'history');
            if (series) history.push(...diagnosticValues(row), row.reasoningMode || 'unknown', '');
            lines.push(history.map(value => csvCell(value)).join(','));
        }
    }
    return lines.join('\n');
}

export function csvFilename(date = new Date()) {
    return `leaderboard-${date.toISOString().slice(0, 10)}.csv`;
}

export function downloadCsv(csv, filename) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}
