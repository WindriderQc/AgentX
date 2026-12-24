'use strict';

async function formatBatchResults(results, { includeTextPayload, includeHeavyPayload, defaultJudgeHost, defaultJudgeModel }) {
    const scores = includeTextPayload ? await require('./numericRanking').detailAssessments(results) : new Map();
    return results.map((r) => {
        const promptText = typeof r.prompt === 'string' ? r.prompt : '';
        const responseText = typeof r.response === 'string' ? r.response : '';

        const inferredJudgeHost = r.judge_host || defaultJudgeHost;
        const inferredJudgeModel = r.judge_model || defaultJudgeModel;
        const inferredScoringMethod = r.scoring_method || (r.success ? 'pending' : 'exec_failed');

        return {
            id: r._id ? r._id.toString() : null,
            ...(scores.has(String(r._id)) && { numericAssessment: scores.get(String(r._id)) }),
            model: r.model,
            host: r.host,
            judge_host: inferredJudgeHost,
            prompt_name: r.prompt_name,
            prompt_level: r.prompt_level,
            prompt_category: r.prompt_category,
            expected_answer: r.expected_answer,
            latency: r.latency,
            tokens_per_sec: r.tokens_per_sec,
            quality_score: r.quality_score,
            quality_explanation: r.quality_explanation,
            judge_prompt: r.judge_prompt,
            judge_model: inferredJudgeModel,
            scoring_method: inferredScoringMethod,
            scoring_type: r.scoring_type,
            evaluation_authority: r.evaluation_authority || 'judge',
            executable_fixture_id: r.executable_fixture_id || null,
            scoring_time_ms: r.scoring_time_ms,
            quick_pattern: r.quick_pattern,
            composite_score: r.composite_score,
            normalized_scores: r.normalized_scores,
            quality_breakdown: r.quality_breakdown,
            success: r.success,
            error: r.error,
            prompt: includeTextPayload ? promptText : undefined,  // Full prompt (opt-in only)
            response: includeTextPayload ? responseText : undefined,  // Full response (opt-in only)
            prompt_preview: promptText
                ? `${promptText.substring(0, 140)}...`
                : (r.prompt_name ? `[${r.prompt_name}]` : ''),
            hardware_snapshot: r.hardware_snapshot,  // Backend, VRAM, quantization info
            response_preview: responseText
                ? `${responseText.substring(0, 100)}...`
                : '',
            timestamp: r.timestamp,
            tokens: r.tokens,
            // Warmup and validation data
            warmup: r.warmup,
            judge_warmup: r.judge_warmup,
            judge_raw_response: r.judge_raw_response,
            thinking: r.thinking || null,
            judge_confidence: r.judge_confidence != null ? r.judge_confidence : null,
            needs_review: r.needs_review || false,
            review_reason: r.review_reason || null,
            excluded_from_leaderboard: r.excluded_from_leaderboard || false,
            decomposed_breakdown: r.decomposed_breakdown || null,
            execution_settings: includeHeavyPayload ? r.execution_settings : undefined,
            // Flatten truncation fields for easy access
            truncation: r.truncation,
            response_truncated: r.truncation?.response_truncated || false,
            judge_response_truncated: r.truncation?.judge_truncated || false
        };
    });
}

module.exports = { formatBatchResults };
