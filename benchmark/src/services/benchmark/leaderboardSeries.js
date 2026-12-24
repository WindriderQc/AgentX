'use strict';

const { generalPromptFilter } = require('../../../../shared/benchmarkQualification');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const ranking = require('./currentGrades');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { groupLeaderboard } = require('./leaderboardGrouping');
const { reasoningByEntry } = require('./leaderboardReasoning');
const { collectBudgets, singleBudget } = require('./leaderboardBudget');
const { attemptScope, attemptFields, summarizeAttempts, entryKey } = require('./leaderboardPerformance');
const { selectComparisonCohort } = require('./qualityCohort');
const {
    annotatePromptCoverage, annotateSharedWithLeader, currentPromptClause,
    loadCatalogPrompts, promptScopeFor, stalePromptExpression
} = require('./promptComparison');

const hasCohort = { quality_cohort_fingerprint: { $type: 'string', $ne: '' } };

function within(base, clause) {
    return { ...base, $and: [...(base.$and || []), clause] };
}

// Classification is exclusive per attempt. A scored row still needs its cohort
// and a current prompt before the ranking may admit it.
const ATTEMPT_REASONS = ['failed_attempts', 'excluded_results', 'pending_score', 'axis_score_missing', 'unscored_results'];
function attemptReasonExpression(scoreField) {
    const hasValue = field => ({ $ne: [{ $ifNull: [`$${field}`, null] }, null] });
    return { $switch: { branches: [
        { case: { $or: [{ $ne: ['$success', true] }, { $eq: ['$infra_error', true] }] }, then: 'failed_attempts' },
        { case: { $eq: ['$excluded_from_leaderboard', true] }, then: 'excluded_results' },
        { case: hasValue(scoreField), then: 'scored' },
        { case: { $eq: ['$scoring_method', 'pending'] }, then: 'pending_score' },
        { case: { $or: ['quality_score', 'composite_score', 'deterministic_score', 'subjective_score'].map(hasValue) },
            then: 'axis_score_missing' }
    ], default: 'unscored_results' } };
}

function observations(match, staleExpression, scoreField = null) {
    const pipeline = [{ $match: match }];
    const counts = {};
    if (scoreField) {
        pipeline.push({ $set: { attemptReason: attemptReasonExpression(scoreField) } });
        for (const reason of ['scored', ...ATTEMPT_REASONS]) {
            counts[reason] = { $sum: { $cond: [{ $eq: ['$attemptReason', reason] }, 1, 0] } };
        }
        Object.assign(counts, attemptFields(scoreField));
    }
    pipeline.push(
        { $sort: { timestamp: -1 } },
        {
            $group: {
                _id: {
                    model: '$model', host: '$host', cohort: '$quality_cohort_fingerprint',
                    stalePrompt: staleExpression
                },
                promptNames: { $addToSet: '$prompt_name' },
                target: { $first: '$execution_target' },
                budgets: collectBudgets(),
                latestTimestamp: { $first: '$timestamp' },
                earliestTimestamp: { $min: '$timestamp' },
                totalTests: { $sum: 1 },
                providerCostNanodollars: { $sum: { $ifNull: ['$provider_cost.costNanodollars', 0] } },
                ...counts
            }
        }
    );
    if (!scoreField) {
        pipeline.push({ $limit: 200 });
        return ranking.aggregate(pipeline);
    }
    return ranking.aggregate(pipeline, GENERALIST_AGGREGATION_OPTIONS);
}

function observationDetails(item) {
    const reasons = ATTEMPT_REASONS.filter(reason => item[reason] > 0);
    const reason = item.scored ? (item._id.cohort ? 'no_eligible_score' : 'missing_quality_cohort')
        : reasons.length === 1 ? reasons[0] : 'no_eligible_score';
    return {
        filterReason: item._id.stalePrompt ? 'prompt_content_changed' : reason,
        observationReasons: Object.fromEntries(reasons.map(key => [key, item[key]])),
        executionBudget: singleBudget(item.budgets),
        attempts: summarizeAttempts(item)
    };
}

async function selectedScope(base) {
    const selected = await selectComparisonCohort(base);
    const scope = await promptScopeFor(selected);
    const scored = { ...base, quality_cohort_fingerprint: selected || { $in: [] } };
    const otherCohort = { quality_cohort_fingerprint: { $ne: selected } };
    const outside = [otherCohort];
    if (scope.pinned) outside.push({ prompt_fingerprint: { $nin: scope.fingerprints } });
    return {
        selectedQualityCohortFingerprint: selected,
        scoreMatch: scope.pinned ? within(scored, currentPromptClause(scope)) : scored,
        summaryMatch: scope.pinned ? within(base, { $or: [otherCohort, currentPromptClause(scope)] }) : base,
        promptScope: scope,
        nonComparableRows: await observations(selected ? within(base, { $or: outside }) : base,
            stalePromptExpression(selected, scope))
    };
}

async function allSeriesScope(base, scoreField) {
    // A cohort which predates per-prompt fingerprints pinned the entire catalog.
    // Its identity is global, even if this view filters out its fingerprinted rows.
    const pinned = await BenchmarkResult.distinct('quality_cohort_fingerprint', {
        ...hasCohort, ...generalPromptFilter('prompt_name'), prompt_fingerprint: { $type: 'string' }
    });
    pinned.push(...ranking.replayCohorts());
    const catalog = pinned.length ? await loadCatalogPrompts() : new Map();
    const promptScope = { pinned: pinned.length > 0, cohorts: new Set(pinned), catalog, fingerprints: [...catalog.keys()] };
    const summaryMatch = pinned.length ? within(base, { $or: [
        { quality_cohort_fingerprint: { $nin: pinned } }, currentPromptClause(promptScope)
    ] }) : base;
    // Preserve every attempted model. Only scored results on obsolete prompt
    // content get a separate historical row; pending/failed rows have no grade.
    const stalePrompt = { $and: [
        { $in: ['$quality_cohort_fingerprint', pinned] },
        { $not: [{ $in: [{ $ifNull: ['$prompt_fingerprint', ''] }, promptScope.fingerprints] }] }
    ] };
    const staleScoredPrompt = { $and: [{ $eq: ['$attemptReason', 'scored'] }, stalePrompt] };
    const [nonComparableRows, modes] = await Promise.all([
        observations(attemptScope(base), staleScoredPrompt, scoreField),
        reasoningByEntry(base, stalePrompt)
    ]);
    return {
        selectedQualityCohortFingerprint: null,
        scoreMatch: { ...summaryMatch, ...hasCohort },
        summaryMatch,
        promptScope: { ...promptScope, reasoningModes: modes },
        nonComparableRows
    };
}

function leaderboardScope(base, allSeries, scoreField) {
    const general = generalPromptFilter('prompt_name', base);
    return allSeries ? allSeriesScope(general, scoreField) : selectedScope(general);
}

// All rows have already passed the caller's host, availability, residency,
// difficulty and source filters. Each visible cohort supplies its own verdict,
// prompt coverage and ranks. No score from a different cohort enters here.
function groupSeries(rows, promptSets, scope, mode = 'all') {
    const byCohort = new Map();
    for (const row of rows) {
        const cohort = row.qualityCohortFingerprint;
        const modes = row.promptContentStale ? scope.reasoningModes.historical : scope.reasoningModes.current;
        const reasoningMode = modes.get(entryKey(row.model, row.host, cohort)) || 'unknown';
        if (mode !== 'all' && mode !== reasoningMode) continue;
        row.reasoningMode = reasoningMode;
        // A roster can enable thinking for only some contenders. Partition
        // before ranking or measuring shared coverage, keeping the original
        // cohort fingerprint intact for the completion and evidence APIs.
        const key = JSON.stringify([cohort, reasoningMode]);
        if (!byCohort.has(key)) byCohort.set(key, []);
        byCohort.get(key).push(row);
    }
    const series = [];
    for (const members of byCohort.values()) {
        const { qualityCohortFingerprint: cohort, reasoningMode } = members[0];
        const grouped = groupLeaderboard(members, { selectedQualityCohortFingerprint: cohort });
        const singleContender = grouped.comparableCount === 1;
        const firstComparable = grouped.groups.find(group => group.comparable);
        if (singleContender) firstComparable.rank = null;
        let promptSet = { perPrompt: false };
        if (scope.cohorts.has(cohort)) {
            const sets = promptSets?.get(cohort) || new Map();
            const scored = members.filter(row => row.generalistScore != null);
            promptSet = { perPrompt: true, ...annotatePromptCoverage(scored, sets, scope.catalog) };
            if (!singleContender) annotateSharedWithLeader(scored, sets, firstComparable?.headline);
        }
        const latestTimestamp = grouped.groups.reduce((latest, group) =>
            group.latestTimestamp && (!latest || group.latestTimestamp > latest) ? group.latestTimestamp : latest, null);
        series.push({
            qualityCohortFingerprint: cohort,
            reasoningMode,
            latestTimestamp,
            groups: grouped.groups,
            comparison: {
                comparableCount: grouped.comparableCount,
                authoritativeCount: grouped.authoritativeCount,
                groupCount: grouped.groupCount,
                scorerFamily: grouped.comparisonScorerFamily,
                selectedQualityCohortFingerprint: cohort,
                promptSet,
                singleContender
            }
        });
    }
    return series.sort((a, b) => (b.latestTimestamp || '').localeCompare(a.latestTimestamp || '')
        || String(a.qualityCohortFingerprint || '').localeCompare(String(b.qualityCohortFingerprint || '')));
}

module.exports = { leaderboardScope, groupSeries, observationDetails };
