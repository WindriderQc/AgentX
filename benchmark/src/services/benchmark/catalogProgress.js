'use strict';

const { generalPromptFilter } = require('../../../../shared/benchmarkQualification');
const ranking = require('./currentGrades');
const Result = require('../../../models/BenchmarkResult');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { qualityRankingMatch } = require('./leaderboardBudget');
const { entryGroupId } = require('./leaderboardPerformance');
const { RANKING_LEVEL_VERSION } = require('./rankingLevels');

// The completion plan and the progress indicator share one definition of a
// covered prompt. Filters on the displayed ranking (axis, difficulty, etc.)
// must never turn an already answered question back into a missing one.
function qualityCoverageMatch(cohorts, catalog) {
    return qualityRankingMatch({
        ...generalPromptFilter('prompt_name'),
        quality_cohort_fingerprint: { $in: cohorts },
        prompt_fingerprint: { $in: [...catalog.keys()] },
        success: true,
        infra_error: { $ne: true },
        excluded_from_leaderboard: { $ne: true },
        // Keep all numeric guards on the score field. A top-level $expr
        // would also constrain the native budget branch, which has no grade.
        quality_score: { $gte: 0, $lte: 10, $type: 'number', $not: { $type: 'array' } }
    });
}

// A single snapshot for both counters. Repetitions do not grow coverage,
// and any valid grade takes precedence over a zero from an exhausted budget.
async function loadCoverageSets(cohorts, catalog) {
    const rows = await ranking.aggregate([
        { $match: qualityCoverageMatch(cohorts, catalog) },
        { $group: {
            _id: entryGroupId(true),
            covered: { $addToSet: '$prompt_fingerprint' },
            graded: { $addToSet: { $cond: [{ $isNumber: '$quality_score' }, '$prompt_fingerprint', null] } }
        } }
    ], GENERALIST_AGGREGATION_OPTIONS);
    const sets = new Map();
    for (const { _id: { cohort, model, host }, covered, graded } of rows) {
        if (!sets.has(cohort)) sets.set(cohort, new Map());
        sets.get(cohort).set(model + '@@' + (host || ''), {
            covered: new Set(covered), graded: new Set(graded.filter(Boolean))
        });
    }
    return sets;
}

function catalogProgress(catalog, evidence) {
    const core = { covered: 0, total: 0 };
    const levels = new Map();
    for (const [key, prompt] of catalog) {
        const level = prompt.rankingLevel ?? null;
        if (!levels.has(level)) levels.set(level, { level, total: 0, covered: 0, graded: 0, budgetOnly: 0 });
        const group = levels.get(level);
        group.total++;
        if (prompt.inCore) core.total++;
        if (!evidence?.covered.has(key)) continue;
        group.covered++;
        if (evidence.graded.has(key)) group.graded++;
        else group.budgetOnly++;
        if (prompt.inCore) core.covered++;
    }
    const covered = evidence?.covered.size || 0;
    const graded = evidence?.graded.size || 0;
    return {
        covered, graded, budgetOnly: covered - graded, total: catalog.size, missing: catalog.size - covered,
        version: RANKING_LEVEL_VERSION,
        byLevel: [...levels.values()].sort((a, b) => (a.level ?? Infinity) - (b.level ?? Infinity)),
        ...(core.total && { core })
    };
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
    const partial = [];
    for (const row of scored) {
        const entries = sets.get(row.qualityCohortFingerprint);
        const evidence = entries?.get(`${row.model}@@${row.host || ''}`);
        const progress = catalogProgress(scope.catalog, evidence);
        row.catalogProgress = { ...progress, canComplete: false };
        if (progress.graded && progress.missing && row.host && row.tier === 'local' && !row.harness) {
            partial.push(row);
        }
    }
    if (!partial.length) return;
    const { resumableCohorts } = require('./catalogCompletion');
    // A quarantined verdict is a grading gap, not an invitation to generate
    // the same answer again. Keep the raw evidence out of quality counts.
    const candidates = [...new Set(partial.map(row => row.qualityCohortFingerprint))];
    const [resumable, failed] = await Promise.all([
        resumableCohorts(candidates),
        Result.find({ ...qualityCoverageMatch(candidates, scope.catalog),
            scorer_version: SCORER_VERSION, 'attention_check.passed': false },
        'model host quality_cohort_fingerprint prompt_fingerprint').lean()
    ]);
    for (const row of partial) {
        const co = row.qualityCohortFingerprint;
        if (!resumable.has(co)) continue;
        const generated = new Set(sets.get(co)?.get(`${row.model}@@${row.host}`)?.covered);
        for (const key of ranking.pendingNumeric(row)) {
            if (scope.catalog.has(key)) generated.add(key);
        }
        for (const entry of failed) {
            if (entry.quality_cohort_fingerprint === co && entry.model === row.model && entry.host === row.host) {
                generated.add(entry.prompt_fingerprint);
            }
        }
        row.catalogProgress.canComplete = generated.size < scope.catalog.size;
    }
}

module.exports = { qualityCoverageMatch, loadCoverageSets, catalogProgress, annotateCatalogProgress };
