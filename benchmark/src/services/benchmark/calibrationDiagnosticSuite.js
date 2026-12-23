'use strict';

const { CANDIDATE_SCORER_VERSION } = require('../scoring/candidateRubric');
const { TRANSFER_SUITE } = require('./calibrationSeriesRequest');
const { loadReferenceSet, referenceSetFingerprint } = require('./judgeQualification');
const { qualificationFailures, summarizeAccuracyCalibration } = require('./judgeCalibration');

// A selector identifies a bundled, independently authored set. There is no
// client-supplied path, case, threshold or executable reference test.
function suiteFor(judge) {
    const diagnostic = Object.hasOwn(judge, 'diagnosticSuite');
    if (diagnostic && (judge.diagnosticSuite !== TRANSFER_SUITE || judge.scorerVersion !== CANDIDATE_SCORER_VERSION)) {
        throw Object.assign(new Error('CALIBRATION_INVALID_SUITE'), { code: 'CALIBRATION_INVALID_SUITE', statusCode: 400 });
    }
    const cases = diagnostic ? require('../../../data/judge-transfer-v1.json') : loadReferenceSet();
    return { cases, referenceFingerprint: referenceSetFingerprint(cases), diagnostic };
}

function probeAnswers(probes) {
    if (!Array.isArray(probes)) return [];
    return probes.filter(p => p?.key === 'expects_yes' || p?.key === 'expects_no').map(probe => ({
        key: probe.key,
        expected: typeof probe.expected === 'boolean' ? probe.expected : null,
        answer: typeof probe.answer === 'boolean' ? probe.answer : null,
        correct: typeof probe.correct === 'boolean' ? probe.correct : null
    }));
}

// Freeze the conclusion with the final release. A later read returns the
// original evaluation even if the active candidate has since changed.
function diagnosticReport(results, total) {
    const summary = summarizeAccuracyCalibration(results, total);
    const cases = results.map(row => ({
        id: row.id, category: row.category, gold_score: row.gold_score, judge_score: row.judge_score,
        abs_diff: row.abs_diff, scoring_method: row.scoring_method ?? null, success: row.success === true,
        identity_case: row.identity_case ?? null, identity_full_marks: row.identity_full_marks ?? null,
        attention_passed: row.attention_check?.passed ?? null,
        probes: probeAnswers(row.attention_check?.probes)
    }));
    return { summary, qualificationFailures: qualificationFailures(summary), cases };
}

module.exports = { suiteFor, diagnosticReport };
