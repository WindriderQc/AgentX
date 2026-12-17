'use strict';

const { buildResultQualificationCard, judgeUsed } = require('./qualificationCard');
const { assessResult } = require('./judgeQualification');
const { projectResultsExplorerEvidence } = require('./resultsExplorerEvidence');

const JUDGE_SCORED_METHODS = new Set([
    'llm_judge', 'decomposed', 'reference', 'reference_quick', 'reasoning', 'hybrid'
]);
const DETERMINISTIC_ONLY_METHODS = new Set([
    'deterministic', 'deterministic_fallback', 'quick', 'pattern',
    'empty_response', 'response_contract_failed'
]);

function scoreEvidenceKind(result = {}) {
    const method = String(result.scoring_method || '').toLowerCase();
    const hasDeterministic = result.deterministic_score !== null
        && result.deterministic_score !== undefined;
    const hasJudge = result.subjective_score !== null
        && result.subjective_score !== undefined;
    if (hasDeterministic && hasJudge) return 'hybrid';
    if (hasDeterministic || DETERMINISTIC_ONLY_METHODS.has(method)) return 'deterministic_only';
    if (hasJudge || JUDGE_SCORED_METHODS.has(method)
        || (!!result.judge_model && !['pending', 'llm_failed', 'skipped', 'disabled'].includes(method))) {
        return 'judge_scored';
    }
    return 'unscored';
}

async function resultDetail(result) {
    const assessment = await assessResult(result, { judgeUsed: judgeUsed(result) });
    const scores = await require('./numericRanking').detailAssessments([result]);
    const numeric = scores.get(String(result._id));
    return {
        ...projectResultsExplorerEvidence(result),
        evidence_mode: scoreEvidenceKind(result),
        qualification_card: buildResultQualificationCard(result, assessment),
        ...(numeric && { numericAssessment: numeric })
    };
}

module.exports = { resultDetail, scoreEvidenceKind };
