'use strict';

const { generalPromptFilter } = require('../../../../shared/benchmarkQualification');
const { promptSetsByEntry } = require('./promptComparison');

// The completion plan and the progress indicator share one definition of a
// covered prompt. Filters on the displayed ranking (axis, difficulty, etc.)
// must never turn an already answered question back into a missing one.
function qualityCoverageMatch(cohorts, catalog) {
    return {
        ...generalPromptFilter('prompt_name'),
        quality_cohort_fingerprint: { $in: cohorts },
        prompt_fingerprint: { $in: [...catalog.keys()] },
        success: true,
        infra_error: { $ne: true },
        excluded_from_leaderboard: { $ne: true },
        quality_score: { $gte: 0, $lte: 10 },
        $expr: { $isNumber: '$quality_score' }
    };
}

function loadCoverageSets(cohorts, catalog) {
    return promptSetsByEntry(qualityCoverageMatch(cohorts, catalog), { groupByCohort: true });
}

// A comparison's promptCoverage is relative to the union of its peers'
// prompts. Keep that evidence intact, even when every participant in a quick
// run has 64/64 in common and there are 165 prompts in the full catalog.
async function annotateCatalogProgress(rows, scope) {
    if (!scope.pinned || !scope.catalog.size) return;
    const scored = rows.filter(row => row.generalistScore != null && row.qualityCohortFingerprint
        && (!scope.cohorts || scope.cohorts.has(row.qualityCohortFingerprint)));
    if (!scored.length) return;

    const cohorts = [...new Set(scored.map(row => row.qualityCohortFingerprint))];
    const sets = await loadCoverageSets(cohorts, scope.catalog);
    const total = scope.catalog.size;
    const partial = [];
    for (const row of scored) {
        const entries = sets.get(row.qualityCohortFingerprint);
        const covered = entries?.get(`${row.model}@@${row.host || ''}`)?.size || 0;
        row.catalogProgress = { covered, total, missing: total - covered, canComplete: false };
        if (covered && covered < total && row.host && row.tier === 'local' && !row.harness) {
            partial.push(row);
        }
    }
    if (!partial.length) return;
    const { resumableCohorts } = require('./catalogCompletion');
    const resumable = await resumableCohorts([...new Set(partial.map(row => row.qualityCohortFingerprint))]);
    for (const row of partial) row.catalogProgress.canComplete = resumable.has(row.qualityCohortFingerprint);
}

module.exports = { qualityCoverageMatch, loadCoverageSets, annotateCatalogProgress };
