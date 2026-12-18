'use strict';

const Replay = require('../../../models/BenchmarkGradeReplay');
const Result = require('../../../models/BenchmarkResult');
const Prompt = require('../../../models/BenchmarkPrompt');
const Batch = require('../../../models/BenchmarkBatch');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { calculateCompositeScore } = require('../scoring/compositeScorer');
const { currentBlindQualification } = require('./blindQualification');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');
const { numericAssessment, isNumeric, PURPOSE } = require('./numericAssessment');

// Score the visible answer of an already admitted generation. The base grade
// must still be current independently of the optional proof reading.
async function proofReadings(candidates, qualified) {
    const readings = new Map();
    if (!candidates.size) return readings;
    const jobs = await Replay.find({ scorerVersion: SCORER_VERSION, purpose: PURPOSE, runtimeReleased: true,
        state: { $in: ['completed', 'partial'] }, 'sources.resultId': { $in: [...candidates.keys()] } },
    { 'grades.score.judge_prompt': 0, 'grades.score.judge_raw_response': 0 }).lean();
    if (!jobs.length) return readings;
    const { qualifiedReplayJobs } = require('./currentReplays');
    const { validateReasoningSource, acceptedReasoningGrade } = require('./numericReasoningReplay');
    const eligible = await qualifiedReplayJobs(jobs);
    const sources = eligible.flatMap(job => job.sources);
    async function index(Model, key) {
        const rows = await Model.find({ _id: { $in: [...new Set(sources.map(s => s[key]))] } }).lean();
        return new Map(rows.map(row => [String(row._id), row]));
    }
    const [batches, prompts] = await Promise.all([index(Batch, 'batchId'), index(Prompt, 'promptId')]);
    for (const job of eligible) {
        for (const grade of job.grades) {
            const id = grade.resultId;
            if (readings.has(id) || !candidates.has(id) || grade.rejected) continue;
            const source = job.sources.find(s => s.resultId === id);
            const proofId = grade.score?.decomposed_breakdown?.blind_qualification;
            if (!source || !proofId || proofId !== await qualified(job.qualificationId, job.qualificationFingerprint, proofId)) continue;
            const { row, base } = candidates.get(id);
            try {
                validateReasoningSource({ row, source, base, batch: batches.get(source.batchId),
                    prompt: prompts.get(source.promptId), scorerVersion: SCORER_VERSION,
                    qualificationFingerprint: job.qualificationFingerprint });
                if (acceptedReasoningGrade(job, source, grade, row, base)) readings.set(id, grade.score);
            } catch (err) {
                if (err.code !== 'GRADE_REPLAY_SOURCE') throw err;
            }
        }
    }
    return readings;
}

// Bound the exact proof checks per event-loop turn, including saved
// readings. Publish one consistent ranking projection after the last group.
const PROOFS_PER_TURN = 4;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

async function assessments(rows, replacements, evidence = new Map()) {
    const replay = new Map(replacements.map(r => [String(r.id), r.fields]));
    const assessed = new Map(), missing = new Map(), qualifications = new Map();
    const qualified = (id, fp, recordedId) => {
        const key = JSON.stringify([id, fp, recordedId]);
        if (!qualifications.has(key)) qualifications.set(key, currentBlindQualification(id, fp, recordedId));
        return qualifications.get(key);
    };
    let checked = 0;
    for (const row of rows) {
        const id = String(row._id);
        const overlay = replay.get(id);
        let base = overlay ? { ...row, ...overlay } : row;
        const proof = base.decomposed_breakdown;
        if (proof?.blind_protocol && (!proof.blind_qualification || proof.blind_qualification !== await qualified(
            proof.blind_math_record, qualificationContractFingerprint(base.judge_qualification_contract), proof.blind_qualification))) {
            base = { ...base, decomposed_breakdown: null };
        }
        if (base.scorer_version !== SCORER_VERSION) continue;
        const assessment = numericAssessment(base, { replayed: !!overlay });
        if (!assessment) continue;
        assessed.set(id, assessment);
        if (assessment.calculationChecks && ++checked % PROOFS_PER_TURN === 0) await nextTurn();
        if (assessment.requiresReasoning && assessment.correct !== null && assessment.reasoningScore === null
            && assessment.rule !== 'human') missing.set(id, { row, base });
    }
    const readings = await proofReadings(missing, qualified);
    for (const [id, supplement] of readings) {
        assessed.set(id, numericAssessment(missing.get(id).base, { supplement }));
        evidence.set(id, supplement);
        if (++checked % PROOFS_PER_TURN === 0) await nextTurn();
    }
    return assessed;
}

async function detailAssessments(results) {
    const ids = results.filter(row => isNumeric(row) && row.success && row._id).map(row => row._id);
    if (!ids.length) return new Map();
    const { rankingReplays } = require('./numericAnswerReplay');
    return assessments(results, await rankingReplays(ids.map(String)));
}

function scoreFields(row, assessment, supplement) {
    const quality = assessment.rankingScore;
    const composite = calculateCompositeScore({ latency: row.latency, tokens_per_sec: row.tokens_per_sec,
        time_to_first_token_ms: row.time_to_first_token_ms, performance_baseline: row.performance_baseline,
        quality_score: quality }, row.prompt_category);
    return { quality_score: quality, composite_score: composite.composite_score,
        deterministic_score: assessment.answerScore, subjective_score: assessment.reasoningScore,
        numericAnswer: assessment.answerScore, numericReasoning: assessment.reasoningScore,
        ...(supplement && {
            judge_model: supplement.judge_model, judge_host: supplement.judge_host,
            judge_qualification_contract: supplement.judge_qualification_contract,
            judge_confidence: supplement.judge_confidence ?? null, scoring_method: 'decomposed',
            attention_check: { passed: true }
        })
    };
}

// Freeze the small calculated fields once per board read. Do not place any
// user text, model output, rubric explanations or reasoning in aggregation literals.
async function rankingAdjustments(replacements) {
    const rows = await Result.find({ 'deterministic_scoring.type': 'numeric', success: true,
        excluded_from_leaderboard: { $ne: true }, infra_error: { $ne: true },
        $or: [{ scorer_version: SCORER_VERSION }, { _id: { $in: replacements.map(r => r.id) } }] },
    { thinking: 0, judge_raw_response: 0, judge_prompt: 0, hardware_snapshot: 0, judge_hardware_snapshot: 0 }).lean();
    const evidence = new Map();
    const scores = await assessments(rows, replacements, evidence);
    const mapping = new Map(replacements.map(r => [String(r.id), r.fields]));
    const ids = [], values = [], pending = [], exempt = [];
    for (const row of rows) {
        const id = String(row._id), assessment = scores.get(id);
        if (!isNumeric(row)) {
            exempt.push(row._id);
            continue;
        }
        if (!assessment || assessment.rule === 'human') continue;
        if (assessment.rankingScore === null) {
            pending.push({ id: row._id, model: row.model, host: row.host,
                cohort: mapping.get(id)?.quality_cohort_fingerprint || row.quality_cohort_fingerprint,
                question: row.prompt_fingerprint });
        } else {
            ids.push(row._id);
            values.push(scoreFields(row, assessment, evidence.get(id)));
        }
    }
    // The database may finish a new grade while this read is in flight.
    // Do not silently rank that answer with a legacy score. Leave failures
    // and ungraded attempts in the denominator, and honour live human edits.
    const human = { human_score: { $type: 'number' }, human_review_status: { $ne: 'rejected' },
        $expr: { $eq: ['$human_score', '$quality_score'] } };
    const stages = [{ $match: { $or: [
        { 'deterministic_scoring.type': { $ne: 'numeric' } }, { success: { $ne: true } },
        { quality_score: null }, { _id: { $in: [...ids, ...exempt] } }, human
    ] } }];
    if (ids.length) stages.push({ $replaceWith: { $cond: [
        { $and: [{ $in: ['$_id', ids] }, { $not: [{ $and: [
            { $isNumber: '$human_score' }, { $eq: ['$human_score', '$quality_score'] },
            { $ne: ['$human_review_status', 'rejected'] }
        ] }] }] },
        { $mergeObjects: ['$$ROOT', { $arrayElemAt: [
            { $literal: values }, { $indexOfArray: [ids, '$_id'] }
        ] }] }, '$$ROOT'
    ] } });
    return { stages, pending };
}

module.exports = { rankingAdjustments, detailAssessments, assessments };
