// The server returns independently ranked series, newest first. A host filter
// narrows the displayed rows while preserving the server's generalist ranks.
import { groupsFromResponse } from './view-model.js';
import { shortCohort } from './verdict.js';
import { formatDate } from './cohort-history.js';

export const REASONING_LABELS = Object.freeze({
    all: 'All modes (separate rankings)',
    on: 'Reasoning on',
    off: 'Reasoning off',
    mixed: 'Mixed reasoning',
    unknown: 'Unknown reasoning mode'
});

export function comparisonSeries(data, options) {
    return data.series.map(series => {
        const fingerprint = series.qualityCohortFingerprint;
        const mode = series.reasoningMode || 'unknown';
        const modeLabel = REASONING_LABELS[mode] || REASONING_LABELS.unknown;
        // An adaptive run can expose separate rankings under one fingerprint.
        const key = `${fingerprint || 'unidentified'}--${mode}`;
        const groups = groupsFromResponse(series, options).map(group => ({
            ...group, key: JSON.stringify([key, group.key])
        }));
        const date = formatDate(series.latestTimestamp);
        const label = fingerprint
            ? [date, series.comparison?.scorerFamily && `scorer ${series.comparison.scorerFamily}`, shortCohort(fingerprint)].filter(Boolean).join(' · ')
            : 'Unknown test conditions';
        return {
            key,
            reasoningMode: mode,
            modeLabel,
            label: `${modeLabel} · ${label}`,
            groups
        };
    }).filter(series => series.groups.length > 0);
}
