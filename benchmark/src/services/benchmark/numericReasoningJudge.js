'use strict';

const logger = require('../../../config/logger');
const { normalizeHostUrl, exactModelNamesMatch } = require('../../../../shared/artifactIdentity');
const judgeConfidence = require('../judgeConfidence');
const { hasUsableAnswer } = require('../scoring/answerDiagnostics');
const { throwIfJudgeCancelled } = require('../scoring/judgeCall');
const { prepareJudgeResponse } = require('../scoring/judgeInput');
const { judgeRequestIdentity } = require('../scoring/judgeRequestIdentity');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { assessJudgeModels, modelFamily } = require('./judgeIndependence');
const { assessJudgeCategories } = require('./judgeQualification');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { blindEvidence } = require('./numericAssessment');
const { validReasoningScore } = require('./numericReasoningReplay');
const { scoreBlindReasoning, blindInput } = require('./blindReasoning');
const { currentBlindQualification } = require('./blindQualification');

function eligible(row, prompt, base, config) {
    return !(row.scoring_method !== 'pending' || row.quality_score != null || row.human_score != null
        || row.human_reviewed_at || row.human_review_status || row.judge_error || row.judge_quality_score != null
        || row.attention_check || row.subjective_score != null || row.prompt_snapshot_embedded !== true
        || !hasUsableAnswer(row) || row.truncation?.hidden_response_cap || row.excluded_from_leaderboard
        || prompt.deterministic_scoring?.strict || config.strict || config.skipLLM || config.enabled === false
        || base.scoring_method !== 'deterministic' || base.deterministic_type !== 'numeric'
        || typeof base.deterministic_pass !== 'boolean' || base.deterministic_pass !== base.matched_expected
        || base.quality_score !== base.deterministic_score
        || base.deterministic_score !== (base.deterministic_pass ? 10 : 0)
        || config.multi_judge?.enabled || config.target?.executionKind === 'harness'
        || !exactModelNamesMatch(row.judge_model, config.model) || normalizeHostUrl(row.judge_host) !== normalizeHostUrl(config.host)
        || !modelFamily(row.model) || !modelFamily(config.model)
        || !assessJudgeModels([row.model], [config.model], 1).authoritative);
}

async function qualification(config, contract) {
    try {
        const { math } = await assessJudgeCategories({
            host: config.host, model: config.model, qualification_contract: contract
        }, ['math']);
        if (math?.status !== 'validated' || !math.record_id) return null;
        const blind = await currentBlindQualification(math.record_id, qualificationContractFingerprint(contract));
        return blind ? { blind_math_record: math.record_id, blind_qualification: blind } : null;
    } catch {
        logger.warn('Could not verify qualifications for blind numeric reasoning');
        return null;
    }
}

// The deterministic comparison has already established the answer. Ask the same
// admitted judge about the visible working once, in the original pending
// write. The board alone blends the two measurements.
async function withNumericReasoning(row, prompt, base, config) {
    if (!eligible(row, prompt, base, config)) return base;
    const contract = buildJudgeQualificationContract(config);
    if (!contract || contract.settings.votingCount !== 1) return base;
    const { text } = blindInput(row.response, prompt);
    if (prepareJudgeResponse(text, config).evidence.response_truncated_for_judge) return base;
    const admission = judgeRequestIdentity(config);
    if (!admission.workloadAdmissionId || !admission.workloadGeneration) return base;
    const stillAdmitted = () => {
        const current = judgeRequestIdentity(config);
        return current.workloadAdmissionId === admission.workloadAdmissionId
            && current.workloadGeneration === admission.workloadGeneration;
    };
    const qualified = await qualification(config, contract);
    throwIfJudgeCancelled(config);
    if (!qualified || !stillAdmitted()) return base;
    const reading = await scoreBlindReasoning(row.response, prompt, config);
    throwIfJudgeCancelled(config);
    const current = await qualification(config, contract);
    throwIfJudgeCancelled(config);
    const grade = { ...reading, scorer_version: SCORER_VERSION, quality_breakdown: reading.breakdown,
        decomposed_breakdown: { ...reading.decomposed_breakdown, ...qualified } };
    const evidence = blindEvidence(grade);
    const accepted = evidence && stillAdmitted() && current?.blind_math_record === qualified.blind_math_record
        && current.blind_qualification === qualified.blind_qualification && validReasoningScore(grade)
        && grade.judge_model === config.model && grade.judge_host === config.host
        && grade.response_chars === text.length && grade.judge_window_chars === text.length;
    const confidence = judgeConfidence.assess(reading, prompt);
    return {
        ...base,
        scoring_method: 'decomposed',
        correctness_source: 'deterministic',
        subjective_score: accepted ? evidence.mean : null,
        breakdown: accepted ? { ...base.breakdown, ...reading.breakdown, answer_correctness: base.deterministic_score }
            : base.breakdown,
        decomposed_breakdown: accepted ? grade.decomposed_breakdown : reading.decomposed_breakdown,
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
