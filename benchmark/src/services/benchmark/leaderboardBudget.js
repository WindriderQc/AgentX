'use strict';

const { attemptScope } = require('./leaderboardPerformance');
const { EXECUTION_REVIEW_REASONS } = require('./executionReview');

// Match only the direct executor's explicit, exhausted output budget with
// no final answer. A second review reason, a hidden runtime cap or a
// diagnostic lane must never turn an excluded result into score evidence.
function budgetFailureExpression() {
    const limit = '$truncation.response_limit';
    const reasons = [EXECUTION_REVIEW_REASONS.thinkingOnly, EXECUTION_REVIEW_REASONS.thinkingBudgetExhausted];
    return { $and: [
        { $eq: ['$success', true] },
        { $ne: ['$infra_error', true] },
        ...['$error', '$judge_error', '$quality_score'].map(path => ({ $eq: [{ $ifNull: [path, null] }, null] })),
        { $eq: ['$excluded_from_leaderboard', true] },
        { $eq: ['$scoring_method', 'response_contract_failed'] },
        { $eq: ['$review_reason', reasons.join('; ')] },
        { $eq: ['$execution_target.executionKind', 'ollama'] },
        { $ne: ['$evaluation_authority', 'executable'] },
        { $eq: ['$execution_settings.rankable_mode', true] },
        { $eq: ['$execution_settings.think', true] },
        { $eq: ['$truncation.thinking_present', true] },
        { $eq: ['$truncation.thinking_only_response', true] },
        { $eq: ['$truncation.thinking_budget_exhausted', true] },
        { $eq: ['$truncation.visible_response_chars', 0] },
        { $eq: [{ $ifNull: ['$response', ''] }, ''] },
        { $eq: ['$truncation.input_truncated', false] },
        { $eq: ['$truncation.visible_response_budget', true] },
        { $eq: ['$truncation.hidden_response_cap', false] },
        { $eq: ['$truncation.response_truncated', true] },
        { $eq: ['$truncation.done_reason', 'length'] },
        { $isNumber: limit }, { $gt: [limit, 0] },
        { $eq: [limit, '$execution_settings.num_predict'] },
        { $eq: [limit, '$truncation.response_tokens'] },
        { $eq: [limit, '$tokens'] }
    ] };
}

// Preserve the host, level, lane, current prompt and cohort restrictions.
// Persisted grades, validity flags, timings and completion stay unchanged.
function qualityRankingMatch(graded) {
    return { $or: [graded, { $and: [attemptScope(graded), {
        scoring_method: 'response_contract_failed',
        prompt_fingerprint: { $type: 'string', $ne: '' },
        quality_cohort_fingerprint: { $type: 'string', $ne: '' },
        $expr: budgetFailureExpression()
    }] }] };
}

// Only call with qualityRankingMatch. The failure branch above has a null
// grade by construction. It contributes no judge confidence of its own.
function qualityRankingStages(match) {
    return [{ $match: match }, { $set: {
        budgetFailure: { $eq: ['$excluded_from_leaderboard', true] },
        quality_score: { $ifNull: ['$quality_score', 0] },
        judge_confidence: { $cond: [{ $eq: ['$excluded_from_leaderboard', true] }, null, '$judge_confidence'] }
    } }];
}

function collectBudgets() {
    return { $addToSet: { output: '$execution_settings.num_predict', context: '$execution_settings.num_ctx' } };
}

// Avoid claiming one known budget for a row that spans multiple settings.
function singleBudget(budgets) {
    if (budgets?.length !== 1) return null;
    const { output, context } = budgets[0];
    return [output, context].every(n => Number.isSafeInteger(n) && n > 0) ? { output, context } : null;
}

module.exports = { budgetFailureExpression, qualityRankingMatch, qualityRankingStages, collectBudgets, singleBudget };
