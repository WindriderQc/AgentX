'use strict';

const { ENHANCED_SCORING_CONFIGS } = require('../scoring/scoringConfigs');
const { numericConclusion } = require('../scoring/numericConclusion');
const { visibleWorking } = require('./blindReasoning');
const { intermediateChecks } = require('../scoring/intermediateChecks');

// Version only the numeric proof overlay. Existing generations, numeric
// conclusions and unrelated grader qualifications remain comparable.
const NUMERIC_POLICY = 'numeric-answer-80-20/v3';
const PURPOSE = 'numeric-reasoning-v2';

function blindEvidence(grade) {
    const detail = grade?.decomposed_breakdown;
    return detail?.blind_protocol === 'blind-math/v2' && detail.blind_math_record && detail.blind_qualification
        ? reasoningEvidence(grade) : null;
}

const measured = value => Number.isFinite(value) && value >= 0 && value <= 10;
const tenth = n => Math.round((n + Number.EPSILON) * 10) / 10;
const dimensions = ENHANCED_SCORING_CONFIGS.math.core_dimensions
    .filter(d => ['method', 'rigor', 'clarity'].includes(d.name));

function needsProof(row) {
    // Ignore the framework's generic answer budget and thinking reminder.
    // A requested conversion (e.g. both fraction and decimal) is not a proof.
    if ((row.scoring_type || row.prompt_category || row.category) !== 'math') return false;
    const question = (typeof row.prompt === 'string' ? row.prompt : '').split(/\n\s*Answer contract:/i, 1)[0];
    const request = /\b(?:show|explain|justify|provide|give|include|write)\s+(?:(?:your|the|a|all|full|complete|detailed|mathematical|intermediate|solution|calculation|step[- ]by[- ]step)\s+){0,5}(?:steps?|work|reasoning|derivation|proof|calculations?|approach|solution process)\b/i;
    return question.split(/[.!?;\n]/).some(s => !/\b(?:without|do not|don't|no need to|need not|optional)\b/i.test(s)
        && (request.test(s) || /(?:^|,|:)\s*(?:prove|derive|demonstrate)\s+/i.test(s)));
}

function reasoningEvidence(grade) {
    const detail = grade?.quality_breakdown;
    if (grade?.scoring_method !== 'decomposed' || grade.attention_check?.passed !== true
        || grade.judge_error || grade.judge_reliable === false || grade.truncation?.judge_truncated
        || grade.truncation?.input_to_judge_truncated || grade.response_truncated_for_judge
        || grade.failed_dimensions?.length || !dimensions.every(d => measured(detail?.[d.name]))) return null;
    return measuredProof(detail);
}

function measuredProof(detail) {
    const sum = dimensions.reduce((n, d) => n + detail[d.name] * d.weight, 0);
    const weight = dimensions.reduce((n, d) => n + d.weight, 0);
    return { method: detail.method, rigor: detail.rigor, clarity: detail.clarity, mean: sum / weight };
}

function isNumeric(row) {
    const d = row?.deterministic_scoring;
    return d?.type === 'numeric' && !d.semantic_validator && !d.validator && !row.semantic_validator
        && !d.answer_numbers?.length && row.evaluation_authority !== 'executable';
}

function numericAssessment(row, { supplement, replayed = false } = {}) {
    if (!isNumeric(row) || !measured(row.quality_score) || row.success !== true || row.infra_error
        || row.excluded_from_leaderboard || typeof row.response !== 'string' || !row.response.trim()) return null;
    const human = measured(row.human_score) && row.human_review_status !== 'rejected'
        && row.human_score === row.quality_score;
    if (!human && (row.attention_check?.passed === false || row.judge_error)) return null;
    const requiresReasoning = needsProof(row);
    const result = numericConclusion(row);
    const correct = typeof result?.correct === 'boolean' ? result.correct : null;
    const answerScore = correct === null ? null : (correct ? 10 : 0);
    const reading = requiresReasoning ? blindEvidence(row) || blindEvidence(supplement) : null;
    // Keep the independent judge receipt immutable. A single demonstrably
    // false equation refutes rigor. Passing a partial check earns no credit.
    const checks = reading && !human ? intermediateChecks(visibleWorking(row.response)) : null;
    const proof = checks?.failed ? measuredProof({ ...reading, rigor: 0 }) : reading;
    const rule = human ? 'human' : requiresReasoning ? 'blended' : 'answer-only';
    let rankingScore = answerScore;
    if (requiresReasoning) {
        rankingScore = proof && answerScore !== null ? tenth(0.8 * answerScore + 0.2 * proof.mean) : null;
    }
    if (human) rankingScore = row.human_score;
    return {
        policy: NUMERIC_POLICY, rule, requiresReasoning, correct, answerScore,
        reasoningScore: proof ? tenth(proof.mean) : null, method: proof?.method ?? null,
        rigor: proof?.rigor ?? null, clarity: proof?.clarity ?? null,
        ...(checks && { calculationChecks: { ...checks, judgeRigor: reading.rigor,
            judgeReasoningScore: tenth(reading.mean) } }),
        recordedScore: row.quality_score, rankingScore, replayed: replayed || !!supplement
    };
}

module.exports = { numericAssessment, blindEvidence, reasoningEvidence, isNumeric, needsProof, PURPOSE, NUMERIC_POLICY };
