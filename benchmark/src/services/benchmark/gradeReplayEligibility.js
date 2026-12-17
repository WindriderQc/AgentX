'use strict';

const { exactModelNamesMatch, normalizeHostUrl } = require('../../../../shared/artifactIdentity');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');

// A new scorer can reassess an older generation. Within one scorer, a bad
// mark or a review flag is never a reason to try another verdict. Only the
// original judge may repair its own explicitly failed attention check.
function replayableGrade(row, qualificationFingerprint) {
    if (row.scorer_version !== SCORER_VERSION) return true;
    const contract = row.judge_qualification_contract;
    return row.attention_check?.passed === false && !!qualificationFingerprint
        && qualificationContractFingerprint(contract) === qualificationFingerprint
        && exactModelNamesMatch(row.judge_model, contract?.artifact?.model)
        && normalizeHostUrl(row.judge_host) === normalizeHostUrl(contract?.artifact?.host);
}

function validReplayCheck(row, score) {
    if (score?.attention_check?.passed === false) return false;
    return row.scorer_version !== SCORER_VERSION || (score?.attention_check?.passed === true
        && score.scoring_method === row.scoring_method && score.judge_model === row.judge_model
        && score.judge_host === row.judge_host);
}

function acceptedReplayGrade(job, source, grade, row) {
    const score = grade.score;
    if (!source || !row || grade.rejected || score?.scorer_version !== SCORER_VERSION
        || grade.originalScorer !== row.scorer_version || grade.originalScore !== row.quality_score
        || grade.promptId !== source.promptId || grade.responseSha256 !== source.responseSha256
        || !Number.isFinite(score.quality_score) || score.quality_score < 0 || score.quality_score > 10
        || score.judge_reliable === false || !validReplayCheck(row, score)
        || !replayableGrade(row, job.qualificationFingerprint)) return false;
    if (['quick', 'deterministic'].includes(score.scoring_method)) return row.scorer_version !== SCORER_VERSION;
    return ['decomposed', 'reference', 'llm_judge'].includes(score.scoring_method)
        && (score.scoring_method !== 'decomposed' || score.attention_check?.passed === true)
        && score.judge_model === job.judgeModel && score.judge_host === job.judgeHost
        && qualificationContractFingerprint(score.judge_qualification_contract) === job.qualificationFingerprint;
}

module.exports = { replayableGrade, validReplayCheck, acceptedReplayGrade };
