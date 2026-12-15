'use strict';

const { classifyBenchmarkError } = require('./errorClassifier');

// Old judge failures wrote to the generation classifier. Only an actual
// failed judge on a successful generation identifies those legacy fields.
function legacyJudgeError(result) {
    if (!result.success || result.scoring_method !== 'llm_failed' || result.judge_error || result.failure_classification) return null;
    return {
        message: result.error || result.quality_explanation || 'Judge failed',
        type: result.error_type || 'unknown', infra: result.infra_error === true,
        httpStatus: result.error_http_status ?? null, legacy: true
    };
}

// One update replaces the current verdict and records recent failures. The
// legacy error text remains readable by existing inspectors. Execution flags,
// quarantine and explicit leaderboard exclusions belong to their own writers.
function judgeWrite(fields, error = null, legacy = null) {
    const current = error ? { ...classifyBenchmarkError(error), at: new Date() } : null;
    const history = [legacy, current].filter(Boolean).map(item => ({
        ...item, message: item.message.slice(0, 2048)
    }));
    return {
        $set: {
            ...fields,
            error: current?.message || null,
            judge_error: current,
            ...(legacy && { infra_error: false, error_type: null, error_http_status: null })
        },
        ...(history.length && { $push: { judge_error_history: { $each: history, $slice: -20 } } })
    };
}

function failedJudgeWrite(error, fields, legacy = null) {
    return judgeWrite({
        scoring_method: 'llm_failed', quality_explanation: error.message,
        quality_score: null, composite_score: null, deterministic_score: null, subjective_score: null,
        deterministic_pass: null, composite_formula: null, normalized_scores: null,
        quality_breakdown: null, decomposed_breakdown: null, judge_confidence: null,
        judge_scores: [], judge_consensus: null, judge_divergence: null,
        judge_tiebreaker_used: false, judge_escalated: false, judge_qualification_contract: null,
        judge_prompt: null, judge_raw_response: null, judge_reported_overall: null,
        semantic_score: null, format_score: null, format_compliant: null, format_gated: null,
        compliance_score: null, accuracy_score: null,
        ...fields
    }, error, legacy);
}

module.exports = { failedJudgeWrite, judgeWrite, legacyJudgeError };
