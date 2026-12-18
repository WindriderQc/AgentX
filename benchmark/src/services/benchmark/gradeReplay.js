'use strict';

// A replay scores one immutable visible answer. The caller owns admission,
// qualification and the append-only record. Never call the in-place rejudge.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
const { promptManifest } = require('./batchResumeEvidence');
const { snapshotMatchesPrompt, cohortFingerprintForBatch } = require('./qualityCohort');
const { buildPromptData } = require('./judgeExecutor');
const { executionReviewReason } = require('./executionReview');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { replayableGrade, validReplayCheck } = require('./gradeReplayEligibility');
const { REASONING_PURPOSE, validateReasoningSource, validReasoningScore } = require('./numericReasoningReplay');
const { needsProof, isNumeric } = require('./numericAssessment');
const { numericConclusion } = require('../scoring/numericConclusion');
const { scoreResponse } = require('../qualityScorer');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { normalizeScoringCategory } = require('../scoring/scoringConfigs');
const { executionApplies } = require('../scoring/executionScoring');
const { hasUsableAnswer } = require('../scoring/answerDiagnostics');
const { throwIfJudgeCancelled } = require('../scoring/judgeCall');

const AUTOMATIC = new Set(['deterministic', 'quick']);
const JUDGED = new Set(['decomposed', 'reference', 'llm_judge']);

function requireSource(ok, reason) {
    if (!ok) throw Object.assign(new Error(`Cannot replay grade: ${reason}`),
        { statusCode: 409, code: 'GRADE_REPLAY_SOURCE' });
}

function requireScore(ok, reason, rejectionReason = 'invalid_score') {
    if (!ok) throw Object.assign(new Error(`Cannot accept replay grade: ${reason}`),
        { statusCode: 422, code: 'GRADE_REPLAY_SCORE', rejectionReason });
}

function validateExecution(row, batch, source, allowSubscription) {
    const { resultId, batchId, cohort, model, host, think, responseSha256 } = source;
    requireSource(String(row._id) === resultId && String(row.batch_id) === batchId
        && String(batch._id) === batchId && row.quality_cohort_fingerprint === cohort
        && batch.quality_cohort_fingerprint === cohort && !!row.scorer_version, 'result or series changed');

    // Earlier answers in a stopped or incomplete run remain usable when
    // their own execution succeeded and the batch retained its authority.
    requireSource(['completed', 'failed', 'stopped'].includes(batch.status)
        && batch.authority_state === 'authoritative' && batch.judge_status === 'completed'
        && !batch.active_slot && batch.campaign_kind === 'model', 'batch is not settled');
    const target = row.execution_target;
    const settings = row.execution_settings;
    requireSource(row.model === model && row.host === host && batch.models?.includes(model)
        && target?.model === model && batch.targets?.some(t => isDeepStrictEqual(t, target)), 'candidate changed');
    const modes = think ? ['on', 'explicit_thinking'] : ['off', 'final_only'];
    requireSource(settings?.rankable_mode === true && typeof think === 'boolean'
        && settings.think === think && modes.includes(settings.think_mode) && batch.execution_config?.think === think
        && Number.isSafeInteger(settings.num_ctx) && Number.isSafeInteger(settings.num_predict), 'generation settings changed');
    if (!allowSubscription || target.executionKind !== 'harness') {
        const candidates = batch.inference_contract_campaign?.candidates || [];
        const candidate = candidates.find(c => c.host === host && c.model === model);
        requireSource(target.executionKind === 'ollama' && target.host === host && !!row.model_digest
            && candidate?.artifactDigest === row.model_digest
            && candidate.contract?.artifact?.digest === row.model_digest, 'candidate changed');
        requireSource(candidate.mode?.think === think && candidate.mode?.sendThink === true
            && candidate.execution?.num_ctx === settings.num_ctx
            && candidate.execution?.num_predict === settings.num_predict, 'generation settings changed');
    }
    requireSource(row.success === true && hasUsableAnswer(row) && !row.response_truncated
        && !row.truncation?.hidden_response_cap && !row.excluded_from_leaderboard
        && !row.judge_error && Number.isFinite(row.quality_score)
        && !executionReviewReason(row.review_reason), 'incomplete or excluded response');
    requireSource(createHash('sha256').update(row.response).digest('hex') === responseSha256, 'answer changed');
    // A prior judge's low confidence belongs to that grade. Human review
    // and generation exclusions have different authority and stay in force.
    requireSource(row.human_score == null && row.judge_quality_score == null && row.human_review_status == null
        && row.human_reviewed_at == null && !row.human_reviewer && !row.human_notes, 'human review');
}

function validateGeneration({ row, prompt, batch, source, scorerVersion }, allowSubscription = false) {
    requireSource(scorerVersion === SCORER_VERSION && row && prompt && batch && source, 'missing input or scorer drift');
    for (const key of ['resultId', 'batchId', 'promptId', 'promptFingerprint', 'cohort', 'model', 'host', 'responseSha256']) {
        requireSource(typeof source[key] === 'string' && source[key].length > 0, `missing ${key}`);
    }
    validateExecution(row, batch, source, allowSubscription);
    const { promptId, promptFingerprint } = source;
    // Batch creation uses hydrated prompts. Restore the same schema defaults
    // when the caller supplied a lean catalog record.
    const catalog = (prompt.toObject ? prompt : BenchmarkPrompt.hydrate(prompt)).toObject({ flattenMaps: true });
    requireSource(row.prompt_snapshot_embedded === true && row.prompt_id === promptId && String(catalog._id) === promptId
        && row.prompt_fingerprint === promptFingerprint && buildPromptFingerprint(catalog) === promptFingerprint
        && snapshotMatchesPrompt(row, catalog), 'question changed');

    // A ranking fingerprint alone does not cover the format, rubric or
    // executable fixture. Check the full original manifest and row snapshot.
    const planned = batch.prompt_manifest?.filter(entry => entry.id === promptId);
    requireSource(planned?.length === 1 && planned[0].fingerprint === promptManifest([catalog])[0].fingerprint
        && (!batch.prompt_ids?.length || batch.prompt_ids.includes(promptId)), 'question manifest changed');
    requireSource(row.evaluation_authority !== 'executable' && !row.executable_fixture_id
        && row.scoring_type === normalizeScoringCategory(catalog.scoring_type || catalog.category), 'unsupported scoring contract');
    for (const key of ['scoring_plan', 'evaluation_authority', 'executable_fixture_id', 'reference_tests',
        'output_contract', 'judge_criteria', 'deterministic_scoring', 'scoring_dimensions']) {
        requireSource(isDeepStrictEqual(row[key] ?? null, catalog[key] ?? null), `changed ${key}`);
    }
    const saved = buildPromptData(row, null);
    requireSource(saved.reference_tests == null || executionApplies(saved), 'invalid reference tests');
    return saved;
}

function validateSource(input) {
    if (input.purpose === REASONING_PURPOSE) return validateReasoningSource(input);
    requireSource(input.purpose === undefined, 'unsupported purpose');
    const saved = validateGeneration(input);
    requireSource(replayableGrade(input.row, input.qualificationFingerprint), 'current grade is not repairable by this judge');
    return saved;
}

function checkedGrade(scores, saved, judgeConfig, contract) {
    const method = scores?.scoring_method;
    const judged = JUDGED.has(method);
    if (method === 'decomposed' || scores?.attention_check != null) {
        const passed = scores.attention_check?.passed;
        requireScore(passed === true, 'attention check failed or missing',
            passed === false ? 'attention_failed' : 'attention_missing');
    }
    requireScore((judged || AUTOMATIC.has(method)) && Number.isFinite(scores.quality_score)
        && scores.quality_score >= 0 && scores.quality_score <= 10 && !scores.error
        && scores.judge_reliable !== false && !scores.judge_errors && !scores.failed_dimensions?.length
        && !scores.response_truncated_for_judge && !scores.truncation?.judge_truncated, 'failed or incomplete scoring');
    if (judged) {
        requireScore(scores.judge_model === judgeConfig.model && scores.judge_host === judgeConfig.host
            && (method === 'llm_judge' || scores.judge_reliable === true), 'unverified judge');
    }
    if (executionApplies(saved)) {
        requireScore(method === 'decomposed' && scores.correctness_source === 'executable'
            && scores.execution_result?.scored === true
            && Number.isFinite(scores.deterministic_score)
            && scores.execution_result.correctness === scores.deterministic_score, 'missing execution evidence');
    }

    // Keep the scoring evidence with its own review flags. No execution or
    // human-review fields from the original result are copied or rewritten.
    const { breakdown, explanation, ...details } = scores;
    return {
        ...details,
        quality_breakdown: breakdown ?? null,
        quality_explanation: explanation ?? null,
        scorer_version: SCORER_VERSION,
        scoring_type: scores.scoring_type || saved.scoring_type,
        judge_model: judged ? judgeConfig.model : null,
        judge_host: judged ? judgeConfig.host : null,
        judge_execution_contract: judged ? judgeConfig.execution_contract : null,
        judge_qualification_contract: judged ? contract : null,
        needs_review: !!scores.needs_review,
        review_reason: scores.review_reason || null
    };
}

async function replayGrade(input) {
    const { row, batch, judgeConfig, source } = input;
    const contract = buildJudgeQualificationContract(judgeConfig);
    const qualificationFingerprint = qualificationContractFingerprint(contract);
    requireSource(input.qualificationFingerprint === undefined || input.qualificationFingerprint === qualificationFingerprint,
        'selected judge contract changed');
    const saved = validateSource({ ...input, qualificationFingerprint });
    const reasoning = input.purpose === REASONING_PURPOSE;
    if (!reasoning) {
        const original = await cohortFingerprintForBatch(batch, batch.judge_config, { scorerVersion: row.scorer_version });
        requireSource(original === source.cohort, 'generation or original judge contract changed');
    }
    requireScore(contract && !judgeConfig.multi_judge?.enabled, 'frozen single judge required');
    throwIfJudgeCancelled(judgeConfig);
    const proof = reasoning || (isNumeric(row) && needsProof(row));
    let scores;
    if (proof) {
        requireSource(typeof numericConclusion(row).correct === 'boolean' && input.blindQualification
            && input.qualificationId, 'missing verified conclusion or blind qualification');
        const { scoreBlindReasoning, blindInput } = require('./blindReasoning');
        scores = await scoreBlindReasoning(row.response, saved, judgeConfig);
        const length = blindInput(row.response, saved).text.length;
        requireScore(scores.decomposed_breakdown?.blind_protocol === 'blind-math/v2'
            && scores.response_chars === length && scores.judge_window_chars === length, 'invalid blind evidence');
        scores.decomposed_breakdown.blind_math_record = input.qualificationId;
        scores.decomposed_breakdown.blind_qualification = input.blindQualification;
    } else {
        scores = await scoreResponse({ response: row.response, prompt: saved, judgeConfig });
    }
    throwIfJudgeCancelled(judgeConfig);
    const grade = checkedGrade(scores, saved, judgeConfig, contract);
    if (proof) requireScore(validReasoningScore(grade), 'incomplete mathematical reasoning evidence');
    if (!reasoning) requireScore(validReplayCheck(row, grade), 'attention repair requires a passing verdict from the original judge',
        grade.attention_check?.passed == null ? 'attention_missing' : 'invalid_score');
    return grade;
}

module.exports = { validateSource, replayGrade, validateGeneration };
