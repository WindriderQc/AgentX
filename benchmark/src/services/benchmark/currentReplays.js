'use strict';

const { createHash } = require('node:crypto');
const Replay = require('../../../models/BenchmarkGradeReplay');
const Result = require('../../../models/BenchmarkResult');
const Batch = require('../../../models/BenchmarkBatch');
const Prompt = require('../../../models/BenchmarkPrompt');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { calculateCompositeScore } = require('../scoring/compositeScorer');
const { acceptedReplayGrade } = require('./gradeReplayEligibility');
const { qualifiedReplayRecords } = require('./judgeQualification');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');
const { assessJudgeModels, modelFamily } = require('./judgeIndependence');

// Carry the original generation boundary forward, but never claim that
// these old batches can be resumed under the new judge and scorer.
function regradedCohort(source, job) {
    return createHash('sha256').update(JSON.stringify([
        'regraded-v1', source.cohort, job.scorerVersion, job.qualificationFingerprint
    ])).digest('hex');
}

function gradeFields(row, cohort, score) {
    const composite = calculateCompositeScore({ latency: row.latency, tokens_per_sec: row.tokens_per_sec,
        time_to_first_token_ms: row.time_to_first_token_ms, performance_baseline: row.performance_baseline,
        quality_score: score.quality_score }, row.prompt_category);
    return {
        quality_cohort_fingerprint: cohort,
        attention_check: score.attention_check ?? null,
        ...(row.deterministic_scoring?.type === 'numeric' && {
            quality_breakdown: score.quality_breakdown ?? null,
            ...(score.decomposed_breakdown?.blind_protocol && { decomposed_breakdown: score.decomposed_breakdown }),
            deterministic_type: score.deterministic_type ?? null,
            deterministic_details: score.deterministic_details ?? null,
            deterministic_mismatch: score.deterministic_mismatch ?? null,
            deterministic_pass: score.deterministic_pass ?? null,
            matched_expected: score.matched_expected ?? null
        }),
        scorer_version: SCORER_VERSION, numeric_scorer_version: null,
        quality_score: score.quality_score, composite_score: composite.composite_score,
        deterministic_score: score.deterministic_score ?? null, subjective_score: score.subjective_score ?? null,
        scoring_method: score.scoring_method, needs_review: !!score.needs_review, review_reason: score.review_reason ?? null,
        judge_model: score.judge_model ?? null, judge_host: score.judge_host ?? null,
        judge_qualification_contract: score.judge_qualification_contract ?? null,
        judge_confidence: score.judge_confidence ?? null,
        judge_target: null, judge_scores: [], judge_consensus: null, judge_escalated: false, judge_tiebreaker_used: false
    };
}

// Validate each job independently even if several jobs cite the same
// original qualification. A successful renewal retains its provenance.
async function qualifiedReplayJobs(jobs) {
    const { verifiedRestoration } = require('./gradeReplayRequest');
    const records = await qualifiedReplayRecords(jobs);
    return jobs.filter(job => {
        const record = records.get(job.qualificationId);
        return record && verifiedRestoration(job) && job.scorerVersion === SCORER_VERSION
            && record.judge_model === job.judgeModel && record.judge_host === job.judgeHost
            && record.qualification_contract_fingerprint === job.qualificationFingerprint
            && qualificationContractFingerprint(job.qualificationContract) === job.qualificationFingerprint
            && modelFamily(job.judgeModel) && Array.isArray(job.sources) && job.sources.length
            && job.sources.every(s => modelFamily(s?.model))
            && assessJudgeModels(job.sources.map(s => s.model), [job.judgeModel], job.sources.length).authoritative;
    });
}

async function currentReplays(resultIds) {
    const jobs = await Replay.find({ scorerVersion: SCORER_VERSION, runtimeReleased: true, purpose: { $exists: false },
        ...(resultIds && { 'sources.resultId': { $in: resultIds } }),
        state: { $in: ['completed', 'partial'] } }, { 'grades.score.judge_prompt': 0, 'grades.score.judge_raw_response': 0 })
        .sort({ finishedAt: -1, _id: -1 }).lean();
    if (!jobs.length) return [];
    const eligible = await qualifiedReplayJobs(jobs);
    if (!eligible.length) return [];
    const { validateSource } = require('./gradeReplay');
    const sources = eligible.flatMap(j => j.sources);
    async function index(model, key, projection) {
        const ids = [...new Set(sources.map(s => s[key]))];
        const rows = await model.find({ _id: { $in: ids } }, projection).lean();
        return new Map(rows.map(r => [String(r._id), r]));
    }
    const [results, batches, prompts] = await Promise.all([
        index(Result, 'resultId', { thinking: 0, judge_prompt: 0, judge_raw_response: 0 }),
        index(Batch, 'batchId'), index(Prompt, 'promptId')
    ]);
    const replacements = new Map();
    for (const job of eligible) {
        for (const grade of job.grades) {
            const id = grade.resultId;
            if (replacements.has(id)) continue;
            const row = results.get(id);
            const source = job.sources.find(s => s.resultId === id);
            if (!acceptedReplayGrade(job, source, grade, row)) continue;
            try {
                validateSource({ row, source, prompt: prompts.get(source.promptId),
                    batch: batches.get(source.batchId), scorerVersion: SCORER_VERSION,
                    qualificationFingerprint: job.qualificationFingerprint });
            } catch (err) {
                if (err.code === 'GRADE_REPLAY_SOURCE') continue;
                throw err;
            }
            // A repaired attention failure belongs to its native series.
            const cohort = row.scorer_version === SCORER_VERSION ? source.cohort : regradedCohort(source, job);
            replacements.set(id, { id: row._id, source, fields: gradeFields(row, cohort, grade.score) });
        }
    }
    return [...replacements.values()];
}

module.exports = { gradeFields, currentReplays, qualifiedReplayJobs, regradedCohort };
