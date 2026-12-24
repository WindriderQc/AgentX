'use strict';

// One blind proof assessment per saved generation, including incorrect
// conclusions. The original score, execution evidence and cohort stay intact.
const { isDeepStrictEqual } = require('node:util');
const { fingerprint, normalizeWorkerReceipt } = require('../../../../shared/workerContract');
const { normalizeBenchmarkTarget, executionHost } = require('../../../../shared/benchmarkTargetContract');
const { isSubscription } = require('../../../../shared/executionEvidence');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { numericAssessment, reasoningEvidence, PURPOSE: REASONING_PURPOSE } = require('./numericAssessment');

function requireSource(ok, reason) {
    if (!ok) throw Object.assign(new Error('Cannot assess numeric reasoning: ' + reason),
        { statusCode: 409, code: 'GRADE_REPLAY_SOURCE' });
}

function validateSubscription(row, batch, target) {
    const settings = row.execution_settings;
    const config = batch.execution_config;
    requireSource(target.mode === 'isolated_model' && target.tier === 'free_cloud' && target.billing === 'included'
        && target.pricing.kind === 'free' && target.capabilities.candidate && target.available
        && isSubscription(target) && !batch.spend_grant && batch.targets.length === 1
        && settings.think === true && settings.sampling_profile === 'production' && config.sampling_profile === 'production'
        && settings.inference_contract_fingerprint === target.profile.fingerprint
        && settings.num_ctx === target.contextWindow && settings.num_predict === config.response_max_tokens,
    'unsupported subscription target');

    // Rebuild the original single-cell envelope locally. The public worker
    // projection omits the environment id and version, which are in the
    // frozen target. Both the tuple hash and the complete receipt must verify.
    const { buildHarnessEnvelope } = require('./harnessBrokerClient');
    const { seedForRepeat } = require('./config');
    const seed = seedForRepeat(config, row.repeat_index);
    requireSource(settings.seed === seed && settings.temperature === (config.temperature ?? null)
        && settings.top_p === (config.top_p ?? null), 'changed subscription sampling');
    const envelope = buildHarnessEnvelope({
        batchId: String(batch._id), cellId: [target.id, row.prompt_id, row.repeat_index].join(':'),
        target, promptText: row.prompt, parameters: {
            temperature: config.temperature, topP: config.top_p, seed, maxTokens: settings.num_predict,
            timeoutMs: config.per_test_timeout_ms, thinking: settings.think
        }
    });
    const raw = row.execution_receipt;
    const identity = raw?.identity;
    requireSource(raw?.fingerprint && raw.executionTupleFingerprint && identity?.environment?.fingerprint === target.profile.fingerprint
        && isDeepStrictEqual(identity.adapter, target.adapter) && isDeepStrictEqual(identity.api, target.api),
    'missing subscription receipt');
    const receipt = normalizeWorkerReceipt({ ...raw, identity: { ...identity, environment: target.profile } }, { envelope });
    const proof = receipt.execution;
    requireSource(receipt.finalState === 'succeeded' && receipt.result.fingerprint === fingerprint(row.response)
        && !receipt.violations.length && !receipt.toolErrors.length && !receipt.humanInterventions.length
        && receipt.usage.turns === 1 && receipt.usage.outputTokens > 0 && receipt.usage.outputTokens <= settings.num_predict
        && isDeepStrictEqual(receipt.usage, row.provider_usage)
        && proof?.source === target.harness.name && proof.targetFingerprint === target.catalogFingerprint && proof.reasoningEffort === 'low'
        && proof.outputLimitMode === 'verified-usage' && proof.providerMaxOutputTokens >= settings.num_predict,
    'invalid subscription execution');
}

function validateLocal(row, batch) {
    const { getFrozenModelExecutionConfig, validateSnapshot } = require('./inferenceContractSnapshot');
    const { seedForRepeat } = require('./config');
    const campaign = batch.inference_contract_campaign;
    const settings = row.execution_settings;
    const candidate = campaign.candidates.find(c => c.host === row.host && c.model === row.model);
    validateSnapshot(candidate.contract, candidate);
    const frozen = getFrozenModelExecutionConfig(campaign, row.model, row.host, batch.execution_config);
    requireSource(frozen.rankable_mode && frozen.think_mode === settings.think_mode
        && settings.artifact_digest === row.model_digest && settings.inference_contract_fingerprint === candidate.contractFingerprint
        && candidate.contractFingerprint === candidate.contract.snapshot.fingerprint && campaign.requestFingerprint
        && settings.inference_contract_request_fingerprint === campaign.requestFingerprint
        && candidate.contract.contextBudget.windowTokens === settings.num_ctx
        && candidate.contract.contextBudget.output.reservedTokens === settings.num_predict
        && settings.seed === seedForRepeat(frozen, row.repeat_index)
        && ['temperature', 'top_p', 'top_k', 'repeat_penalty', 'sampling_profile'].every(key =>
            (frozen[key] ?? null) === (settings[key] ?? null)), 'local generation contract changed');
}

function validateOriginalExecution({ row, batch, prompt, source }) {
    const { cohortFingerprintForBatchSync } = require('./qualityCohort');
    requireSource(cohortFingerprintForBatchSync(batch, batch.judge_config, { scorerVersion: row.scorer_version }) === source.cohort,
        'generation or original judge contract changed');
    const target = normalizeBenchmarkTarget(row.execution_target);
    const settings = row.execution_settings;
    requireSource(target.fingerprint === row.execution_target.fingerprint && executionHost(target) === row.host
        && settings.num_predict > 0 && settings.num_predict === row.truncation?.response_limit
        && row.prompt === (settings.hint_applied ? prompt.prompt + '\n\n' + settings.hint_text : prompt.prompt),
    'execution target or issued question changed');
    if (target.executionKind === 'harness') validateSubscription(row, batch, target);
    else validateLocal(row, batch);
    return target;
}

function validateReasoningSource(input) {
    try {
        const { row, prompt, batch, source, scorerVersion, qualificationFingerprint, base } = input;
        const saved = require('./gradeReplay').validateGeneration(input, true);
        const deterministic = base?.scoring_method === 'deterministic'
            && base.deterministic_type === 'numeric' && typeof base.matched_expected === 'boolean'
            && base.deterministic_pass === base.matched_expected
            && Number.isFinite(base.deterministic_score) && base.deterministic_score === base.quality_score
            && !base.judge_error && !base.attention_check && base.subjective_score == null
            && !['method', 'rigor', 'clarity'].some(key => base.quality_breakdown?.[key] != null);
        const legacy = base?.scoring_method === 'decomposed' && base.attention_check?.passed === true
            && base.judge_reliable !== false && !base.judge_error && !base.judge_errors
            && !base.failed_dimensions?.length && !base.response_truncated_for_judge
            && qualificationContractFingerprint(base.judge_qualification_contract) === qualificationFingerprint
            && Number.isFinite(base.quality_score) && base.quality_score >= 0 && base.quality_score <= 10;
        requireSource(base?.scorer_version === SCORER_VERSION && (deterministic || legacy)
            && saved.scoring_type === 'math' && saved.category === 'math' && saved.reference_tests == null
            && !!qualificationFingerprint, 'missing current verified math grade');
        const assessment = numericAssessment({ ...row, ...base, response: row.response, prompt: row.prompt });
        requireSource(typeof assessment?.correct === 'boolean' && (!deterministic || assessment.correct === base.matched_expected)
            && assessment.requiresReasoning && assessment.rule !== 'human' && assessment.reasoningScore === null,
            'no missing reasoning assessment');
        const target = validateOriginalExecution(input);
        if (row.scorer_version === SCORER_VERSION) {
            requireSource(row.scoring_method === base.scoring_method && base.quality_cohort_fingerprint === source.cohort
                && row.quality_score === base.quality_score && row.deterministic_score === base.deterministic_score
                && row.judge_model === batch.judge_config.model && row.judge_host === batch.judge_config.host
                && isDeepStrictEqual(row.judge_execution_contract, batch.judge_config.execution_contract)
                && qualificationContractFingerprint(row.judge_qualification_contract) === qualificationFingerprint
                && qualificationContractFingerprint(buildJudgeQualificationContract(batch.judge_config)) === qualificationFingerprint,
            'native grade or judge changed');
        } else {
            const { regradedCohort } = require('./currentReplays');
            requireSource(target.executionKind === 'ollama'
                && base.quality_cohort_fingerprint === regradedCohort(source, { scorerVersion, qualificationFingerprint }),
            'missing current local replay by this judge');
        }
        return saved;
    } catch (error) {
        if (error.code === 'GRADE_REPLAY_SOURCE') throw error;
        requireSource(false, 'invalid generation evidence');
    }
}

function validReasoningScore(score) {
    return score?.scorer_version === SCORER_VERSION && validReasoningMeasurement(score);
}

// Controls bind the measurement to their own versioned suite. Saved
// generations must always go through validReasoningScore above.
function validReasoningMeasurement(score) {
    const probes = score?.attention_check?.probes;
    return score?.scoring_type === 'math'
        && score.judge_reliable === true && !score.error && !score.judge_errors
        && Number.isFinite(score.quality_score) && score.quality_score >= 0 && score.quality_score <= 10
        && reasoningEvidence(score) !== null && Array.isArray(probes) && probes.length === 2
        && [true, false].every(expected => probes.some(p => p?.key === (expected ? 'expects_yes' : 'expects_no')
            && p.expected === expected && p.answer === expected && p.correct === true));
}

// Include the effective grade as well as the generation. A later change to
// their evidence must not move this measurement to a different source.
function sourceFingerprint({ source, row, base }) {
    return fingerprint({
        source, prompt: row.prompt, settings: row.execution_settings, target: row.execution_target.fingerprint,
        receipt: row.execution_receipt?.fingerprint, digest: row.model_digest,
        original: [row.scorer_version, row.scoring_method, row.quality_score],
        effective: [base.scorer_version, base.quality_cohort_fingerprint, base.scoring_method, base.quality_score,
            base.deterministic_score, base.quality_breakdown, base.matched_expected, base.deterministic_pass]
    });
}

function acceptedReasoningGrade(job, source, grade, row, base) {
    const { intentHash, verifiedRestoration } = require('./gradeReplayRequest');
    const score = grade?.score;
    const length = row && require('./blindReasoning').blindInput(row.response, row).text.length;
    return !!(job?.purpose === REASONING_PURPOSE && job.runtimeReleased === true && verifiedRestoration(job)
        && ['completed', 'partial'].includes(job.state) && job.scorerVersion === SCORER_VERSION
        && source && row && base && grade && !grade.rejected && job.intentHash === intentHash(job)
        && job.sources?.some(item => isDeepStrictEqual(source, item))
        && job.reservations?.includes([source.resultId, REASONING_PURPOSE].join('/'))
        && grade.resultId === source.resultId && grade.promptId === source.promptId
        && grade.originalScore === row.quality_score && grade.originalScorer === row.scorer_version
        && grade.responseSha256 === source.responseSha256 && grade.sourceFingerprint === sourceFingerprint({ row, source, base })
        && validReasoningScore(score) && score.judge_model === job.judgeModel && score.judge_host === job.judgeHost
        && score.decomposed_breakdown?.blind_protocol === 'blind-math/v2'
        && score.decomposed_breakdown.blind_math_record === job.qualificationId && !!score.decomposed_breakdown.blind_qualification
        && score.response_chars === length && score.judge_window_chars === length
        && score.judge_execution_contract?.num_ctx === job.qualificationContract?.settings?.numCtx
        && score.judge_execution_contract?.artifact?.digest === job.qualificationContract?.artifact?.digest
        && score.judge_execution_contract?.artifact?.runtimeFingerprint === job.qualificationContract?.artifact?.runtimeFingerprint
        && job.qualificationFingerprint && qualificationContractFingerprint(job.qualificationContract) === job.qualificationFingerprint
        && qualificationContractFingerprint(score.judge_qualification_contract) === job.qualificationFingerprint);
}

module.exports = { validateOriginalExecution, REASONING_PURPOSE, validateReasoningSource, validReasoningScore, validReasoningMeasurement, sourceFingerprint, acceptedReasoningGrade };
