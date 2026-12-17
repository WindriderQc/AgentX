'use strict';

const logger = require('../../../config/logger');
const { normalizeHostUrl, exactModelNamesMatch } = require('../../../../shared/artifactIdentity');
const decomposedJudge = require('../decomposedJudge');
const judgeConfidence = require('../judgeConfidence');
const { hasUsableAnswer } = require('../scoring/answerDiagnostics');
const { throwIfJudgeCancelled } = require('../scoring/judgeCall');
const { prepareJudgeResponse } = require('../scoring/judgeInput');
const { judgeRequestIdentity } = require('../scoring/judgeRequestIdentity');
const { getCategoryDimensionWeights } = require('../scoring/routeScoring');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { assessJudgeModels, modelFamily } = require('./judgeIndependence');
const { assessJudgeCategories } = require('./judgeQualification');
const { buildJudgeQualificationContract } = require('./judgeQualificationContract');
const { numericAssessment, reasoningEvidence } = require('./numericAssessment');
const { validReasoningScore } = require('./numericReasoningReplay');

function eligible(row, prompt, base, config) {
    if (row.scoring_method !== 'pending' || row.quality_score != null || row.human_score != null
        || row.human_reviewed_at || row.human_review_status || row.judge_error || row.judge_quality_score != null
        || row.attention_check || row.subjective_score != null || row.prompt_snapshot_embedded !== true
        || !hasUsableAnswer(row) || row.truncation?.hidden_response_cap || row.excluded_from_leaderboard
        || prompt.scoring_type !== 'math' || prompt.category !== 'math' || prompt.reference_tests
        || prompt.deterministic_scoring?.strict || config.strict || config.skipLLM || config.enabled === false
        || base.deterministic_pass !== true || base.matched_expected !== true || base.quality_score !== base.deterministic_score
        || config.multi_judge?.enabled || config.target?.executionKind === 'harness'
        || !exactModelNamesMatch(row.judge_model, config.model) || normalizeHostUrl(row.judge_host) !== normalizeHostUrl(config.host)
        || !modelFamily(row.model) || !modelFamily(config.model)
        || !assessJudgeModels([row.model], [config.model], 1).authoritative
        || prepareJudgeResponse(row.response, config).evidence.response_truncated_for_judge) return false;
    const assessment = numericAssessment({
        ...prompt, quality_score: base.quality_score, response: row.response, success: row.success,
        evaluation_authority: row.evaluation_authority, semantic_validator: row.semantic_validator,
        response_truncated: row.response_truncated, truncation: row.truncation
    });
    return assessment?.correct === true && assessment.requiresReasoning;
}

async function qualification(config, contract) {
    try {
        const { math } = await assessJudgeCategories({
            host: config.host, model: config.model, qualification_contract: contract
        }, ['math']);
        return math?.status === 'validated' ? math.record_id : null;
    } catch {
        logger.warn('Could not verify math qualification for numeric reasoning');
        return null;
    }
}

// The ordinary scorer has already established the answer. Ask the same
// admitted judge about the visible working once, in the original pending
// write. The board alone blends the two measurements.
async function withNumericReasoning(row, prompt, base, config) {
    if (!eligible(row, prompt, base, config)) return base;
    const contract = buildJudgeQualificationContract(config);
    if (!contract || contract.settings.votingCount !== 1) return base;
    const admission = judgeRequestIdentity(config);
    if (!admission.workloadAdmissionId || !admission.workloadGeneration) return base;
    const qualified = await qualification(config, contract);
    throwIfJudgeCancelled(config);
    const current = judgeRequestIdentity(config);
    if (!qualified || current.workloadAdmissionId !== admission.workloadAdmissionId
        || current.workloadGeneration !== admission.workloadGeneration) return base;
    const reading = await decomposedJudge.score(row.response, {
        ...prompt, _dimensionWeights: getCategoryDimensionWeights(prompt)
    }, config);
    throwIfJudgeCancelled(config);
    const grade = { ...reading, scorer_version: SCORER_VERSION, quality_breakdown: reading.breakdown };
    const accepted = validReasoningScore(grade)
        && grade.judge_model === config.model && grade.judge_host === config.host
        && grade.response_chars === row.response.length && grade.judge_window_chars === row.response.length
        && await qualification(config, contract) === qualified;
    const confidence = judgeConfidence.assess(reading, prompt);
    return {
        ...base,
        scoring_method: 'decomposed',
        correctness_source: 'deterministic',
        subjective_score: accepted ? reasoningEvidence(grade).mean : null,
        breakdown: accepted ? { ...base.breakdown, ...reading.breakdown, answer_correctness: base.deterministic_score }
            : base.breakdown,
        decomposed_breakdown: reading.decomposed_breakdown,
        attention_check: reading.attention_check,
        judge_prompt: reading.judge_prompt,
        judge_raw_response: reading.judge_raw_response,
        scoring_time_ms: base.scoring_time_ms + reading.scoring_time_ms,
        judge_confidence: accepted ? confidence.judge_confidence : null,
        prompt_complexity: confidence.prompt_complexity,
        needs_review: !accepted || confidence.needs_review,
        review_reason: [confidence.review_reason, !accepted && 'Numeric reasoning assessment unavailable']
            .filter(Boolean).join('; ') || null
    };
}

module.exports = { withNumericReasoning };
