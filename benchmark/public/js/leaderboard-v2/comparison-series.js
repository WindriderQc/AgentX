// The server returns independently ranked series, newest first. A host filter
// narrows the displayed rows while preserving the server's generalist ranks.
import { groupsFromResponse } from './view-model.js';
import { shortCohort } from './verdict.js';
import { formatDate } from './cohort-history.js';

export function comparisonSeries(data, options) {
    return data.series.map(series => {
        const groups = groupsFromResponse(series, options).map(group => ({
            ...group, key: JSON.stringify([series.qualityCohortFingerprint, group.key])
        }));
        const fingerprint = series.qualityCohortFingerprint;
        const date = formatDate(series.latestTimestamp);
        const label = fingerprint
            ? [date, series.comparison?.scorerFamily && `scorer ${series.comparison.scorerFamily}`, shortCohort(fingerprint)].filter(Boolean).join(' · ')
            : 'Unknown test conditions';
        return {
            key: fingerprint || 'unidentified',
            label,
            groups
        };
    }).filter(series => series.groups.length > 0);
}
