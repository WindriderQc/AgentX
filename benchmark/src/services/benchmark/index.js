/**
 * Benchmark Service
 * Business logic for LLM performance testing and quality scoring
 * Implements Service-Oriented Architecture pattern
 *
 * This is the main facade that preserves the singleton API while
 * delegating to modular sub-components.
 */

const { getConfiguredHosts } = require('../../helpers/ollamaHostConfig');

// Import sub-modules
const { DEFAULT_EXECUTION_CONFIG } = require('./config');
const { seedPrompts, cleanupStaleBatches, getPrompts, getConfigPresets } = require('./init');
const { residencyOf } = require('../probePlacement');
const { runTest, startBatch, resumeBatch, executeBatch, stopBatch } = require('./execution');
const { getResults, getSummary, getDashboard, compareModels, getQualityBreakdown, getModelTrends, compareBatches, getBatchQualityBreakdown } = require('./results');
const {
    getBatches,
    getBatch,
    getBatchStatsByTag,
    clearResults,
    clearFailedResults,
    getActiveStats
} = require('./batches');
const { getJudgeLeaderboard, getJudgeBreakdown, getJudgeActivity, getTruncationStats } = require('./judges');
const {
    calculateAllGeneralistScores,
    getActiveCategoryWeights,
    getCategoryScoresByModel,
    getLeaderboardEntryStats,
    buildCategoryEvidenceView
} = require('./generalistScore');
const { getLeaderboardPerformanceSummary, scorerVersionsByEntry, entryKey } = require('./leaderboardPerformance');
const { voiceByEntry, voiceKey } = require('./leaderboardVoice');
const { groupLeaderboard } = require('./leaderboardGrouping');
const { annotateQualityRanking } = require('./pairedRanking');
const { qualityRankingMatch } = require('./leaderboardBudget');
const { annotateJsonDiagnostics } = require('./jsonDiagnostics');
const { annotateCatalogProgress } = require('./catalogProgress');
const { assessLeaderboardRows } = require('./judgeQualification');
const { readRanking } = require('./currentGrades');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { leaderboardScope, groupSeries, observationDetails } = require('./leaderboardSeries');
const {
    annotatePromptCoverage, annotateSharedWithLeader, promptSetsByEntry
} = require('./promptComparison');
const { getTopCategoryFromAverages } = require('./modelMetadata');
const { getCurrentHostModelSnapshot, isModelAvailableForRow, serializeHostModelSnapshot } = require('./modelAvailability');
const { judgeResult, judgeBatch, stopJudging, getJudgingStatus } = require('./judging');
const { getEfficiencyMap } = require('./efficiencyMap');

/**
 * BenchmarkService class - facade preserving original API
 */
class BenchmarkService {
    // Initialization
    seedPrompts = seedPrompts;
    cleanupStaleBatches = cleanupStaleBatches;
    getPrompts = getPrompts;
    getConfigPresets = getConfigPresets;

    getExecutionConfigDefaults() {
        return { ...DEFAULT_EXECUTION_CONFIG };
    }

    // Execution
    runTest = runTest;
    startBatch = startBatch;
    resumeBatch = resumeBatch;
    executeBatch = executeBatch;
    stopBatch = stopBatch;

    // Results and Dashboard
    getResults = getResults;
    getSummary = getSummary;
    getDashboard = getDashboard;
    compareModels = compareModels;
    getQualityBreakdown = getQualityBreakdown;
    getBatchQualityBreakdown = getBatchQualityBreakdown;
    getModelTrends = getModelTrends;
    compareBatches = compareBatches;

    // Batches
    getBatches = getBatches;
    getBatch = getBatch;
    getBatchStatsByTag = getBatchStatsByTag;
    clearResults = clearResults;
    clearFailedResults = clearFailedResults;
    getActiveStats = getActiveStats;

    // Judges
    getJudgeLeaderboard = getJudgeLeaderboard;
    getJudgeBreakdown = getJudgeBreakdown;
    getJudgeActivity = getJudgeActivity;
    getTruncationStats = getTruncationStats;

    // Judging (decoupled from execution)
    judgeResult = judgeResult;
    judgeBatch = judgeBatch;
    stopJudging = stopJudging;
    getJudgingStatus = getJudgingStatus;

    // Efficiency Map
    getEfficiencyMap = getEfficiencyMap;

    // Generalist Leaderboard
    // axis param ∈ {'composite' (default), 'deterministic', 'subjective', 'quality'}
    // selects which numeric field aggregations key off:
    //   composite     → composite_score (latency-aware "headline" leaderboard)
    //   quality       → quality_score (judge quality only, 0-10 scale)
    //   deterministic → deterministic_score (0-10 scale)
    //   subjective    → subjective_score (0-10 scale)
    async getGeneralistLeaderboard(options = {}) {
        return readRanking(options, () => this.buildLeaderboard(options));
    }

    async buildLeaderboard(options) {
        const requestedAxis = options.axis === 'deterministic' ? 'deterministic'
            : options.axis === 'subjective' ? 'subjective'
            : options.axis === 'quality' ? 'quality'
            : 'composite';
        const includeCloud = options.includeCloud !== false;
        // The latency-aware composite mixes hardware-local latency with WAN and
        // provider queueing. It is intentionally available only on the
        // local-only board.
        const axis = includeCloud && requestedAxis === 'composite' ? 'quality' : requestedAxis;
        const hostScope = options.hostScope === 'primary' ? 'primary'
            : options.hostScope === 'current' ? 'current'
            : 'all';
        const challengeScope = options.challengeScope === 'advanced' ? 'advanced'
            : options.challengeScope === 'foundation' ? 'foundation'
            : 'all';
        const allSeries = options.series === 'all';
        const includeUnavailableModels = options.includeUnavailableModels === undefined ? allSeries : options.includeUnavailableModels === true;
        const scoreField = axis === 'deterministic' ? 'deterministic_score'
            : axis === 'subjective' ? 'subjective_score'
            : axis === 'quality' ? 'quality_score'
            : 'composite_score';

        const categoryWeights = await getActiveCategoryWeights();
        // Defense in depth per scoring-contract-v1 §2.7: infra-failed rows never surface
        // in a leaderboard, even though success:true already excludes them.
        const leaderboardMatch = {
            success: true,
            infra_error: { $ne: true },
            // Flagged for review still counts; see generalistScoreAggregation.
            excluded_from_leaderboard: { $ne: true },
            // Every axis is now driven by a populated score field; without
            // this filter the aggregate averages over a sea of nulls and
            // produces phantom rankings. Pre-fix this guard was skipped for
            // the composite axis because composite resolved to quality_score,
            // which was almost always present once judging completed —
            // composite_score has the same property post-judging, but the
            // explicit guard removes that implicit assumption.
            [scoreField]: { $ne: null }
        };
        const addMatchClause = (clause) => {
            leaderboardMatch.$and = [...(leaderboardMatch.$and || []), clause];
        };
        if (!includeCloud) {
            addMatchClause({
                $or: [
                    { 'execution_target.tier': 'local' },
                    { execution_target: null },
                    { execution_target: { $exists: false } }
                ]
            });
        }
        const configuredHosts = getConfiguredHosts()
            .map((host) => ({ name: host.name, url: host.url }))
            .filter((host) => host.url);
        const configuredHostUrls = configuredHosts.map((host) => host.url);
        const primaryHostUrl = configuredHosts[0]?.url || null;
        const hostFilterApplied = Boolean((hostScope === 'current' && configuredHostUrls.length > 0)
            || (hostScope === 'primary' && primaryHostUrl));
        if (hostScope === 'primary' && primaryHostUrl) {
            leaderboardMatch.host = primaryHostUrl;
        } else if (hostFilterApplied) {
            if (includeCloud) {
                addMatchClause({
                    $or: [
                        { host: { $in: configuredHostUrls } },
                        { 'execution_target.tier': { $in: ['free_cloud', 'paid_cloud'] } }
                    ]
                });
            } else {
                leaderboardMatch.host = { $in: configuredHostUrls };
            }
        }
        if (challengeScope === 'advanced') {
            leaderboardMatch.prompt_level = { $gte: 4, $lte: 5 };
        } else if (challengeScope === 'foundation') {
            leaderboardMatch.prompt_level = { $gte: 1, $lte: 3 };
        }
        const { scoreMatch, summaryMatch, selectedQualityCohortFingerprint, promptScope, nonComparableRows } =
            await leaderboardScope(leaderboardMatch, allSeries, scoreField);
        const groupOptions = { groupByCohort: allSeries };
        const qualityRanking = axis === 'quality' ? qualityRankingMatch(scoreMatch) : null;
        const rankingMatch = qualityRanking || scoreMatch;
        const [categoryMap, performanceSummary, scorerVersionsByRow, voiceRows, availabilitySnapshot, entryStats, promptSets] =
            await Promise.all([
                getCategoryScoresByModel(scoreMatch, { scoreField, qualityRanking, ...groupOptions }),
                getLeaderboardPerformanceSummary(summaryMatch, { scoreField }),
                scorerVersionsByEntry(scoreMatch, groupOptions),
                voiceByEntry().catch(() => new Map()),
                getCurrentHostModelSnapshot(),
                getLeaderboardEntryStats(rankingMatch, groupOptions),
                promptScope.pinned ? promptSetsByEntry(rankingMatch, groupOptions) : null
            ]);
        const challengeFilterApplied = challengeScope !== 'all';
        const generalistScores = await calculateAllGeneralistScores(scoreMatch, {
            categoryWeights, categoryMap, scoreField, ...groupOptions,
            difficultyPenaltyEnabled: challengeScope !== 'foundation'
        });
        const leaderboard = [];
        const rankedRows = [];
        const scoredEntries = new Set();
        for (const [key, data] of generalistScores) {
            if (allSeries && !entryStats.has(key)) continue;
            const [model, host, cohort] = key.split('@@');
            const catScores = categoryMap.get(key) || {};
            const totalTests = Object.values(catScores).reduce((sum, c) => sum + (c.count || 0), 0);
            const budgetFailures = Object.values(catScores).reduce((sum, c) => sum + (c.budgetFailures || 0), 0);
            // A campaign with no graded evidence stays in observations.
            if (budgetFailures && budgetFailures === totalTests) continue;
            const stats = entryStats.get(key) || {};
            const harnessEvidence = stats.harnessEvidence || { rankable: true, reason: null };
            const categoryView = buildCategoryEvidenceView(
                catScores,
                data.categoryAverages,
                categoryWeights
            );

            const row = {
                model,
                host: host || null,
                host_available: stats.executionTarget?.executionKind === 'harness'
                    ? stats.executionTarget.available !== false
                    : isModelAvailableForRow({ model, host: host || null }, availabilitySnapshot),
                executionTarget: stats.executionTarget || null,
                provider: stats.executionTarget?.provider || 'ollama',
                tier: stats.executionTarget?.tier || 'local',
                harness: stats.executionTarget?.harness || null,
                pricing: stats.executionTarget?.pricing || null,
                providerCostNanodollars: stats.providerCostNanodollars || 0,
                qualityCohortFingerprint: stats.qualityCohortFingerprint || cohort || selectedQualityCohortFingerprint,
                rankable: harnessEvidence.rankable !== false,
                harnessEvidence,
                generalistScore: data.generalistScore,
                weightedSum: data.weightedSum,
                coveragePenalty: data.coveragePenalty,
                difficultyPenalty: data.difficultyPenalty || 0,
                difficultyCoverage: data.difficultyCoverage,
                fullScopeMinLevel: data.fullScopeMinLevel,
                requiredPromptLevels: data.requiredPromptLevels || [],
                missingRequiredLevelsByCategory: data.missingRequiredLevelsByCategory || {},
                minFullScopeResults: data.minFullScopeResults || 0,
                fullScopeEligible: data.fullScopeEligible === true,
                evidenceStatus: data.evidenceStatus || null,
                evidenceConfidence: data.evidenceConfidence ?? null,
                evidenceConfidenceCoverage: data.evidenceConfidenceCoverage ?? null,
                evidenceConfidenceTarget: data.evidenceConfidenceTarget ?? null,
                evidenceConfidencePenalty: data.evidenceConfidencePenalty || 0,
                avgWithinCategoryStdDev: data.avgWithinCategoryStdDev,
                coverage: data.coverage,
                testedCategories: data.testedCategories,
                totalTests,
                budgetFailures,
                executionBudget: stats.executionBudget || null,
                confidenceMargin: data.confidenceMargin ?? null,
                confidenceMethod: data.confidenceMethod || null,
                confidenceSampleSize: data.confidenceSampleSize || 0,
                confidenceRepeatCount: data.confidenceRepeatCount || 0,
                confidenceWeighted: data.confidenceWeighted || false,
                categoryConfidence: data.categoryConfidence || null,
                recommended_category: getTopCategoryFromAverages(categoryView.categoryAverages, model),
                categoryAverages: categoryView.categoryAverages,
                categoryEvidence: categoryView.categoryEvidence,
                promptLevelCounts: stats.promptLevelCounts || {},
                minPromptLevel: stats.minPromptLevel || null,
                maxPromptLevel: stats.maxPromptLevel || null,
                contextCounts: stats.contextCounts || {},
                judgeModels: stats.judgeModels || [],
                judgeTargets: stats.judgeTargets || [],
                judgedRows: stats.judgedRows ?? null,
                judgeIdentityMissingRows: stats.judgeIdentityMissingRows ?? null,
                needsReviewCount: stats.needsReviewCount || 0,
                lowConfidenceCount: stats.lowConfidenceCount || 0,
                earliestTimestamp: stats.earliestTimestamp || null,
                latestTimestamp: stats.latestTimestamp || null,
                evidenceCompatibility: harnessEvidence.rankable === false
                    ? 'incomplete_harness_evidence'
                    : 'comparable',
                filtered: data.filtered || false,
                filterReason: data.filterReason || harnessEvidence.reason || null,
                emptyRate: data.emptyRate || 0
            };
            Object.assign(row, performanceSummary.lookup(model, host, row.qualityCohortFingerprint));
            row.voice = voiceRows.get(voiceKey(model, host)) || null;
            // Rows behind one score must share a scorer generation; mixed
            // generations are different scales and cannot be averaged.
            const versions = scorerVersionsByRow.get(key) || null;
            row.scorerVersions = versions ? versions.counts : {};
            if (versions?.numericScoreRevisions) row.numericScoreRevisions = versions.numericScoreRevisions;
            if (versions?.mixed) {
                row.rankable = false;
                row.filterReason = row.filterReason || 'mixed_scorer_versions';
            }

            rankedRows.push(row);
            if (allSeries) scoredEntries.add(key);
            if (includeUnavailableModels || row.host_available) {
                leaderboard.push(row);
            }
        }
        for (const item of nonComparableRows) {
            const target = item.target || null;
            const stalePrompt = item._id.stalePrompt === true;
            // Scored rows already carry their cohort's attempts. A separate
            // observation only adds evidence for an unscored entry or stale prompt.
            if (allSeries && !stalePrompt && scoredEntries.has(entryKey(item._id.model, item._id.host, item._id.cohort))) continue;
            const row = {
                model: item._id.model,
                host: item._id.host || null,
                host_available: target?.executionKind === 'harness'
                    ? target.available !== false
                    : isModelAvailableForRow({ model: item._id.model, host: item._id.host || null }, availabilitySnapshot),
                executionTarget: target,
                provider: target?.provider || 'ollama',
                tier: target?.tier || 'local',
                harness: target?.harness || null,
                pricing: target?.pricing || null,
                providerCostNanodollars: item.providerCostNanodollars || 0,
                qualityCohortFingerprint: item._id.cohort || null,
                rankable: false,
                generalistScore: null,
                totalTests: item.totalTests || 0,
                evidenceStatus: stalePrompt ? 'stale_prompt_content' : 'non_comparable_cohort',
                evidenceCompatibility: 'non_comparable',
                filterReason: stalePrompt ? 'prompt_content_changed' : 'quality_cohort_fingerprint_mismatch',
                promptContentStale: stalePrompt,
                stalePrompts: stalePrompt ? (item.promptNames || []).filter(Boolean).sort().slice(0, 25) : [],
                latestTimestamp: item.latestTimestamp || null,
                categoryAverages: {},
                categoryEvidence: {},
                testedCategories: 0,
                coverage: 0,
                fullScopeEligible: false,
                filtered: false
            };
            // Stale-prompt rows share the cohort of the ranked row, whose
            // performance summary they would only repeat.
            if (!stalePrompt) Object.assign(row, performanceSummary.lookup(row.model, row.host, row.qualityCohortFingerprint));
            if (allSeries) {
                Object.assign(row, observationDetails(item));
                row.earliestTimestamp = item.earliestTimestamp || null;
                row.evidenceStatus = row.filterReason;
            }
            row.scorerVersions = row.performance?.scorerVersions || {};
            if (includeUnavailableModels || row.host_available) leaderboard.push(row);
        }

        // A judged rank is authoritative only when its grader is qualified for
        // the exact judge and scorer version; the verdict carries the causes.
        const graderQualifications = await assessLeaderboardRows(leaderboard, { axis });
        leaderboard.forEach((row, index) => { row.graderQualification = graderQualifications[index]; });
        // Residency of the host behind each row, so CPU and GPU runs compare like with like.
        leaderboard.forEach((row) => { row.residency = row.host ? residencyOf(row.host) : null; });
        if (['cpu', 'gpu'].includes(options.residency)) {
            leaderboard.splice(0, leaderboard.length, ...leaderboard.filter(row => row.residency === options.residency));
        }

        // Full-scope rows rank ahead of partial evidence. Partial rows remain
        // visible/auditable, but they no longer masquerade as comparable
        // leaders just because a narrow hard-level slice scored well.
        leaderboard.sort((a, b) => {
            if (a.rankable !== b.rankable) return a.rankable ? -1 : 1;
            if (a.fullScopeEligible !== b.fullScopeEligible) return a.fullScopeEligible ? -1 : 1;
            return (b.generalistScore ?? -Infinity) - (a.generalistScore ?? -Infinity);
        });

        await Promise.all([
            annotateCatalogProgress(leaderboard, promptScope),
            annotateJsonDiagnostics(leaderboard, promptScope, scoreMatch)
        ]);
        const metadata = {
            ...(options.evidence === 'generations' ? { evidence: 'generations' } : {
                scorerVersion: SCORER_VERSION, numericPolicy: require('./numericAssessment').NUMERIC_POLICY
            }),
            categoryWeights,
            confidenceWeighted: leaderboard.some(row => row.confidenceWeighted),
            axis,
            hostScope,
            hostFilterApplied,
            configuredHosts,
            primaryHostUrl,
            includeUnavailableModels,
            includeCloud,
            requestedAxis,
            selectedQualityCohortFingerprint,
            hostModelSnapshot: serializeHostModelSnapshot(availabilitySnapshot),
            challengeScope,
            challengeFilterApplied,
            challengeLevelRange: challengeScope === 'advanced'
                ? { min: 4, max: 5 }
                : challengeScope === 'foundation'
                    ? { min: 1, max: 3 }
                    : null
        };
        if (allSeries) {
            const reasoningMode = options.reasoningMode || 'all';
            const series = groupSeries(leaderboard, promptSets, promptScope, reasoningMode);
            await annotateQualityRanking(series, rankingMatch, categoryWeights, {
                catalog: challengeFilterApplied ? null : promptScope.catalog,
                scoreField, difficultyPenaltyEnabled: challengeScope !== 'foundation'
            });
            return { ...metadata, reasoningMode, series };
        }

        const grouped = groupLeaderboard(leaderboard, { selectedQualityCohortFingerprint });
        const promptSet = promptSets
            ? { perPrompt: true, ...annotatePromptCoverage(rankedRows, promptSets, promptScope.catalog) }
            : { perPrompt: false };
        if (promptSets) annotateSharedWithLeader(rankedRows, promptSets, grouped.groups.find(group => group.comparable)?.headline);
        return {
            ...metadata,
            leaderboard,
            groups: grouped.groups,
            comparison: {
                comparableCount: grouped.comparableCount,
                authoritativeCount: grouped.authoritativeCount,
                groupCount: grouped.groupCount,
                scorerFamily: grouped.comparisonScorerFamily,
                selectedQualityCohortFingerprint,
                promptSet,
                rule: selectedQualityCohortFingerprint
                    ? 'quality cohort (judge, scorer version, contexts) covering the most models in scope, the most recent on a tie; results compared only on prompts as the catalog holds them today'
                    : 'no comparable quality cohort in scope; historical results remain unranked'
            }
        };
    }
}

// Export singleton instance (preserves original API)
module.exports = new BenchmarkService();
