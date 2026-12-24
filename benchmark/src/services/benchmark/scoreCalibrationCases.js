'use strict';

const { calibrationPrompt, evaluateCalibrationCase } = require('./judgeCalibration');
const { usingCandidateRubric } = require('../scoring/candidateRubric');
const { rethrowIfJudgeCancelled } = require('../scoring/judgeCall');

async function scoreCalibrationCases(cases, judgeConfig) {
    const { scoreResponse } = require('../qualityScorer');
    const results = [];
    for (const item of cases) {
        const start = Date.now();
        try {
            const scores = await scoreResponse({
                response: item.response,
                prompt: calibrationPrompt(item),
                judgeConfig
            });

            // Only decomposed scoring asks these two probes. A missing answer
            // cannot make the candidate pass with an unknown attention check.
            const incomplete = usingCandidateRubric() && scores.scoring_method === 'decomposed'
                && (typeof scores.attention_check?.passed !== 'boolean'
                    || scores.attention_check.probes?.length !== 2
                    || !scores.attention_check.probes.every(p => typeof p.answer === 'boolean'));
            const grade = evaluateCalibrationCase({ ...item, expert_scores: { overall: item.gold_score } },
                incomplete ? { ...scores, quality_score: null } : scores);
            results.push({
                id: item.id,
                category: item.category,
                tier: item.tier,
                gold_score: item.gold_score,
                judge_score: grade.judge_score,
                diff: grade.absolute_error === null ? null : Math.round((grade.judge_score - item.gold_score) * 10) / 10,
                abs_diff: grade.absolute_error === null ? null : Math.round(grade.absolute_error * 10) / 10,
                latency_ms: Date.now() - start,
                success: grade.judge_score !== null,
                scoring_method: scores.scoring_method || null,
                explanation: scores.explanation || null,
                breakdown: scores.breakdown || null,
                decomposed_breakdown: scores.decomposed_breakdown || null,
                secondary_bounds: scores.secondary_bounds || null,
                gates: scores.gates || null,
                judge_prompt: scores.judge_prompt || null,
                judge_raw_response: scores.judge_raw_response || null,
                needs_review: scores.needs_review === true,
                identity_case: grade.identity_case,
                attention_check: scores.attention_check || null,
                primary_cap: scores.primary_cap || null,
                identity_full_marks: grade.identity_full_marks,
                keying: grade.keying,
                error: incomplete ? 'Incomplete attention check' : grade.judge_score === null ? (scores.error || 'Scoring returned no valid grade') : null
            });
        } catch (err) {
            rethrowIfJudgeCancelled(err, judgeConfig);
            results.push({
                id: item.id,
                category: item.category,
                tier: item.tier,
                gold_score: item.gold_score,
                judge_score: null,
                diff: null,
                abs_diff: null,
                latency_ms: Date.now() - start,
                success: false,
                error: err.message
            });
        }
    }
    return results;
}

module.exports = { scoreCalibrationCases };
