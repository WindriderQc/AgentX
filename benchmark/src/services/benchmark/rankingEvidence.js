'use strict';

const ranking = require('./currentGrades');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { qualityRankingStages } = require('./leaderboardBudget');
const { rankingStability } = require('./rankingStability');

const identity = row => JSON.stringify([row.model, row.host || '', row.qualityCohortFingerprint]);

// One query for the model table and its optional paired analyses. No prompt
// text, response, reasoning or seed list leaves the service in the projection.
async function questionEvidence(match, cohorts) {
    const rows = await ranking.aggregate([
        ...qualityRankingStages({ $and: [match, { quality_cohort_fingerprint: { $in: [...cohorts] },
            prompt_fingerprint: { $type: 'string' } }] }),
        { $match: { quality_score: { $gte: 0, $lte: 10 } } },
        { $group: {
            _id: { model: '$model', host: '$host', qualityCohortFingerprint: '$quality_cohort_fingerprint',
                question: '$prompt_fingerprint' },
            category: { $first: '$prompt_category' }, level: { $first: '$prompt_level' },
            name: { $first: '$prompt_name' },
            minScore: { $min: '$quality_score' }, maxScore: { $max: '$quality_score' },
            duration: { $sum: '$latency' },
            timed: { $sum: { $cond: [{ $and: [{ $isNumber: '$latency' }, { $gt: ['$latency', 0] }] }, 1, 0] } },
            seeds: { $addToSet: { $cond: [{ $isNumber: '$execution_settings.seed' }, '$execution_settings.seed', null] } },
            checked: { $sum: { $cond: [{ $isNumber: '$numericAnswer' }, 1, 0] } },
            correct: { $sum: { $cond: [{ $eq: ['$numericAnswer', 10] }, 1, 0] } },
            reasoningCount: { $sum: { $cond: [{ $isNumber: '$numericReasoning' }, 1, 0] } },
            reasoningSum: { $sum: '$numericReasoning' },
            sum: { $sum: '$quality_score' }, count: { $sum: 1 },
            confidence: { $sum: '$judge_confidence' }, known: { $sum: { $cond: [{ $isNumber: '$judge_confidence' }, 1, 0] } }
        } }
    ], GENERALIST_AGGREGATION_OPTIONS);
    const byEntry = new Map();
    for (const { _id, ...row } of rows) {
        const key = identity(_id);
        if (!byEntry.has(key)) byEntry.set(key, new Map());
        byEntry.get(key).set(_id.question, row);
    }
    return byEntry;
}

// Always use the same denominator on an incomplete and a completed run.
// A cell sum contains exactly one mean per covered prompt, including zeros.
// The all-level headline remains the native weighted generalist score.
function rankingBreakdown(catalog, questions) {
    const cells = new Map();
    for (const [key, prompt] of catalog) {
        const { category, rankingLevel: level = null } = prompt;
        const id = JSON.stringify([level, category]);
        if (!cells.has(id)) cells.set(id, { level, category, total: 0, covered: 0, sum: 0,
            coreTotal: 0, coreCovered: 0, coreSum: 0 });
        const cell = cells.get(id);
        cell.total++;
        if (prompt.inCore) cell.coreTotal++;
        const answer = questions.get(key);
        if (!answer) continue;
        if (answer.category !== category || answer.level !== prompt.level || !(answer.count > 0)
            || !Number.isFinite(answer.sum) || answer.sum < 0 || answer.sum > 10 * answer.count) return null;
        cell.covered++;
        cell.sum += answer.sum / answer.count;
        if (prompt.inCore) {
            cell.coreCovered++;
            cell.coreSum += answer.sum / answer.count;
        }
    }
    return [...cells.values()].sort((a, b) => (a.level ?? Infinity) - (b.level ?? Infinity)
        || String(a.category).localeCompare(String(b.category)));
}

function attachRankingEvidence(entries, byEntry, catalog) {
    for (const row of entries) {
        const questions = byEntry.get(identity(row));
        if (!questions || questions.size !== row.catalogProgress.covered
            || [...questions.keys()].some(key => !catalog.has(key))) continue;
        const cells = rankingBreakdown(catalog, questions);
        if (!cells) continue;
        row.rankingCells = cells;
        const attempts = [...questions.values()];
        const total = key => attempts.reduce((sum, q) => sum + (q[key] || 0), 0);
        const checked = total('checked'), reasoningCount = total('reasoningCount');
        const unresolved = ranking.pendingNumeric(row).filter(key => catalog.has(key)).length;
        if (checked || unresolved) row.numericAssessment = {
            checked, correct: total('correct'), unresolved, reasoningCount,
            reasoningMean: reasoningCount ? Math.round(10 * total('reasoningSum') / reasoningCount) / 10 : null,
            rule: reasoningCount || unresolved ? 'blended' : 'answer-only'
        };
        if (!row.catalogProgress.missing && ['off', 'on'].includes(row.reasoningMode)) {
            row.rankingStability = rankingStability(questions, catalog);
        }
    }
}

module.exports = { questionEvidence, identity, rankingBreakdown, attachRankingEvidence };
