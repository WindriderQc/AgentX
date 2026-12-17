'use strict';

// Operator-only correction for the 2.23 -> 2.24 numeric extractor change.
// The batch, judge, generation and calibration still belong to their original
// cohort. Moving just the numeric rows would split a completed catalog.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const BenchmarkBatch = require('../../../models/BenchmarkBatch');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const { generalPromptFilter } = require('../../../../shared/benchmarkQualification');
const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
const { snapshotMatchesPrompt, cohortFingerprintForBatch } = require('../benchmark/qualityCohort');
const { buildPromptData } = require('../benchmark/judgeExecutor');
const { scoreResponse } = require('../qualityScorer');
const { hasUsableAnswer } = require('../scoring/answerDiagnostics');
const { calculateCompositeScore } = require('../scoring/compositeScorer');
const { SCORER_VERSION } = require('../scoring/scorerVersion');

const SOURCE = '2.23.0';
const TARGET = '2.24.0';
const ELIGIBLE = {
    scorer_version: SOURCE,
    scoring_method: 'deterministic',
    'deterministic_scoring.type': 'numeric',
    'deterministic_scoring.strict': true
};

// All inputs and output fields participate in the compare-and-set, including
// optional review flags which may be added after the preview.
const FIELDS = `batch_id model host model_digest timestamp updated_at prompt_id prompt_fingerprint prompt_name prompt_category prompt_level
    prompt prompt_snapshot_embedded expected_answer reference_answer deterministic_scoring output_contract semantic_validator
    scoring_method scoring_type scoring_plan evaluation_authority success error infra_error judge_error
    response response_truncated truncation excluded_from_leaderboard needs_review human_review_status
    human_reviewed_at human_score judge_quality_score judge_scores subjective_score quality_cohort_fingerprint
    scorer_version scorer_history numeric_scorer_version deterministic_type deterministic_score deterministic_pass
    deterministic_mismatch matched_expected semantic_score quality_score quality_breakdown quality_explanation
    format_score format_compliant format_gated composite_formula composite_score normalized_scores
    composite_profile_used latency tokens_per_sec time_to_first_token_ms performance_baseline`.split(/\s+/);

function strictNumeric(prompt) {
    const d = prompt.deterministic_scoring;
    if (prompt.evaluation_authority !== 'deterministic' || d?.type !== 'numeric' || d.strict !== true
        || d.semantic_validator || d.validator || prompt.semantic_validator || prompt.scoring_plan
        || prompt.output_contract?.type !== 'number_only') return null;
    const tolerance = d.numeric_tolerance ?? 0.001;
    if (!Number.isFinite(tolerance) || tolerance < 0) return null;
    return { tolerance, relative: d.relative_match ?? false };
}

function refusal(row, prompt) {
    if (row.numeric_scorer_version != null) return 'already revised';
    if (row.excluded_from_leaderboard || row.needs_review || row.human_review_status != null
        || row.human_reviewed_at != null || row.human_score != null || row.judge_quality_score != null) {
        return 'excluded or reviewed';
    }
    if (row.success !== true || row.judge_error || row.response_truncated || !hasUsableAnswer(row)) {
        return 'missing or incomplete response';
    }
    // The fingerprint alone does not include the format or deterministic settings.
    if (row.prompt_snapshot_embedded !== true || !prompt || String(prompt._id) !== row.prompt_id
        || !snapshotMatchesPrompt(row, prompt) || !row.expected_answer
        || !strictNumeric(row) || !isDeepStrictEqual(strictNumeric(row), strictNumeric(prompt))
        || !isDeepStrictEqual(row.output_contract, prompt.output_contract)) return 'prompt or contract mismatch';
    if (row.deterministic_type !== 'numeric' || row.composite_formula !== 'deterministic_only'
        || row.judge_scores?.length || row.subjective_score != null || row.deterministic_mismatch
        || row.prompt_category !== 'math' || row.scoring_type !== 'math' || row.format_gated) return 'other scoring path';
    if (!Number.isFinite(row.quality_score) || row.quality_score !== row.deterministic_score
        || row.quality_score !== row.semantic_score || row.quality_score !== row.quality_breakdown?.overall
        || row.matched_expected !== row.deterministic_pass || typeof row.matched_expected !== 'boolean') {
        return 'inconsistent grade';
    }
    return null;
}

function composite(row, quality_score) {
    const calculated = calculateCompositeScore({
        quality_score, latency: row.latency, tokens_per_sec: row.tokens_per_sec,
        time_to_first_token_ms: row.time_to_first_token_ms, performance_baseline: row.performance_baseline
    }, row.prompt_category);
    return {
        composite_score: calculated.composite_score,
        composite_profile_used: calculated.composite_profile_used,
        normalized_scores: calculated.normalized
    };
}

async function proposal(row) {
    const before = composite(row, row.quality_score);
    if (!Object.entries(before).every(([k, v]) => isDeepStrictEqual(row[k], v))) return { reason: 'composite changed' };
    const scores = await scoreResponse({ response: row.response, prompt: buildPromptData(row), skipLLM: true });
    if (scores.scoring_method !== 'deterministic' || scores.deterministic_type !== 'numeric'
        || scores.composite_formula !== 'deterministic_only' || !Number.isFinite(scores.quality_score)
        || scores.needs_review || scores.format_score !== row.format_score
        || scores.format_compliant !== row.format_compliant) return { reason: 'unexpected scoring or format' };
    if (scores.quality_score === row.quality_score && scores.matched_expected === row.matched_expected) return {};
    return { patch: {
        quality_score: scores.quality_score, quality_breakdown: scores.breakdown, quality_explanation: scores.explanation,
        deterministic_score: scores.deterministic_score, deterministic_pass: scores.deterministic_pass,
        matched_expected: scores.matched_expected, semantic_score: scores.semantic_score,
        ...composite(row, scores.quality_score)
    } };
}

async function verifiedBatch(batch) {
    if (batch?.status !== 'completed' || batch.judge_status !== 'completed'
        || batch.authority_state !== 'authoritative' || !batch.quality_cohort_fingerprint) return null;
    const cohort = await cohortFingerprintForBatch(batch, batch.judge_config, { scorerVersion: SOURCE });
    return cohort === batch.quality_cohort_fingerprint ? cohort : null;
}

async function writeCorrection(row, patch, digest) {
    if (await verifiedBatch(await BenchmarkBatch.findById(row.batch_id).lean()) !== row.quality_cohort_fingerprint) {
        throw new Error(`Batch for ${row._id} changed. Preview the remaining grades again.`);
    }
    const previous = Object.fromEntries(Object.keys(patch).map(k => [k, row[k]]));
    const at = new Date();
    const history = {
        scorer_version: SOURCE, quality_score: row.quality_score, composite_score: row.composite_score,
        quality_cohort_fingerprint: row.quality_cohort_fingerprint, rules: ['numeric_replay'], carried_at: at,
        target_scorer_version: TARGET, target_quality_score: patch.quality_score,
        target_composite_score: patch.composite_score, replay_digest: digest, previous
    };
    // Exact BSON snapshot. Do not let schema defaults change the filter
    // or interpret a saved object as an operator. One atomic write per answer.
    const guard = { _id: row._id };
    for (const k of FIELDS) guard[k] = Object.hasOwn(row, k) ? { $eq: row[k], $exists: true } : { $exists: false };
    const result = await BenchmarkResult.collection.updateOne(guard, {
        $set: { ...patch, numeric_scorer_version: TARGET, updated_at: at },
        $push: { scorer_history: history }
    });
    if (result.modifiedCount !== 1) throw new Error(`Answer ${row._id} changed. Preview the remaining grades again.`);
}

async function replayNumericGrades({ apply = null } = {}) {
    if (SCORER_VERSION !== TARGET) throw new Error('This replay requires the 2.24.0 scorer');
    const prompts = await BenchmarkPrompt.find(generalPromptFilter()).lean();
    const byFingerprint = new Map(prompts.map(p => [buildPromptFingerprint(p), p]));
    const rows = await BenchmarkResult.find(ELIGIBLE).select(FIELDS.join(' ')).sort({ _id: 1 }).lean();
    const batches = new Map();
    const changes = [];
    const summary = { from: SOURCE, to: TARGET, examined: rows.length, unchanged: 0, skipped: {}, changes: [], written: 0 };
    const hash = createHash('sha256').update(JSON.stringify([SOURCE, TARGET]));
    for (const row of rows) {
        let reason = refusal(row, byFingerprint.get(row.prompt_fingerprint));
        if (!reason) {
            const id = String(row.batch_id);
            if (!batches.has(id)) batches.set(id, await verifiedBatch(await BenchmarkBatch.findById(row.batch_id).lean()));
            if (!batches.get(id) || batches.get(id) !== row.quality_cohort_fingerprint) reason = 'unverified batch';
        }
        const outcome = reason ? { reason } : await proposal(row);
        hash.update(JSON.stringify([row, outcome]));
        if (outcome.reason) {
            summary.skipped[outcome.reason] = (summary.skipped[outcome.reason] || 0) + 1;
        } else if (outcome.patch) {
            changes.push({ row, patch: outcome.patch });
            summary.changes.push({ id: String(row._id), before: row.quality_score, after: outcome.patch.quality_score });
        } else summary.unchanged++;
    }
    summary.digest = hash.digest('hex');
    if (apply !== null) {
        if (apply !== summary.digest) throw new Error('Preview digest changed. No writes made.');
        for (const { row, patch } of changes) {
            await writeCorrection(row, patch, summary.digest);
            summary.written++;
        }
    }
    return summary;
}

module.exports = { replayNumericGrades };
