'use strict';

// Supplemental authored controls for the blind math judge. Run only inside
// the caller's existing qualification workload, with its exact frozen judge.
const { fingerprint } = require('../../../../shared/workerContract');
const { getJudgeCancelSignal, throwIfJudgeCancelled } = require('../scoring/judgeCall');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { CANDIDATE_SCORER_VERSION, usingCandidateRubric } = require('../scoring/candidateRubric');
const { BLIND_PROTOCOL, MARKER_CHECKS, blindInput, scoreBlindReasoning } = require('./blindReasoning');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('./judgeQualificationContract');
const { reasoningEvidence } = require('./numericAssessment');
const { validReasoningMeasurement } = require('./numericReasoningReplay');

const criteria = {
    minMethod: 8, minMean: 8, maxVariation: 1,
    minRigorDrop: 2, minMeanDrop: 1
};

// Stop just before evaluating the last operation. Removing the conclusion
// must leave the same complete method, including the intermediate product.
function controls(name, task, work, answer, wrong, defect) {
    const prompt = { prompt: task, category: 'math', scoring_type: 'math',
        deterministic_scoring: { type: 'numeric' }, expected_answer: String(answer) };
    const final = value => 'Final answer: ' + value;
    function control(variant, response, text) {
        return { id: name + '/' + variant, prompt, response, expectedInput: fingerprint({ task, text }) };
    }
    return [
        control('correct', work + '\n' + final(answer), work),
        control('changed', work + '\n' + final(wrong), work),
        control('omitted', work, work),
        defect ? control('error', defect + '\n' + final(answer), defect)
            : control('unsupported', final(answer), 'Submitted text: [REDACTED]')
    ];
}

const cases = [
    ...controls('arithmetic',
        'There are 7 packets of 8 counters each and 4 loose counters. How many counters are there in total? Show your work.',
        'The packets contain 7 × 8 = 56 counters. Including the loose counters gives the sum 56 + 4.',
        60, 61,
        'The packets contain 7 × 8 = 13 counters. Including the loose counters gives the sum 13 + 4.'),
    ...controls('congruence',
        'What is the least nonnegative remainder of 38 divided by 7? Show your work.',
        'Since 5 × 7 = 35 and 6 × 7 = 42, we have 35 ≤ 38 < 42. The remainder is 38 − 35.',
        3, 4)
];

function fingerprintFor(scorer) {
    return fingerprint({ version: 'blind-controls/v2', protocol: BLIND_PROTOCOL,
        markerChecks: MARKER_CHECKS, scorer, cases, criteria });
}
const suiteFingerprint = fingerprintFor(SCORER_VERSION);

function measurement(score, config, input, scorerVersion) {
    const grade = { ...score, scorer_version: scorerVersion, quality_breakdown: score?.breakdown };
    if (!validReasoningMeasurement(grade) || score.decomposed_breakdown?.blind_protocol !== BLIND_PROTOCOL
        || score.judge_model !== config.model || score.judge_host !== config.host
        || score.judge_errors !== 0 || score.response_chars !== input.text.length
        || score.judge_window_chars !== input.text.length) return null;

    // Keep both measured probe answers and all three dimensions so that the
    // decision can be recomputed without retaining inference logs.
    const { method, rigor, clarity } = grade.quality_breakdown;
    return {
        scoring_type: grade.scoring_type, scoring_method: grade.scoring_method, scorer_version: grade.scorer_version,
        judge_reliable: grade.judge_reliable, judge_errors: grade.judge_errors,
        decomposed_breakdown: { blind_protocol: score.decomposed_breakdown.blind_protocol },
        quality_breakdown: { method, rigor, clarity }, quality_score: grade.quality_score,
        attention_check: { passed: grade.attention_check.passed,
            probes: grade.attention_check.probes.map(({ key, expected, answer, correct }) =>
                ({ key, expected, answer, correct })) }
    };
}

async function runBlindControls(judgeConfig) {
    const contract = buildJudgeQualificationContract(judgeConfig);
    const signal = getJudgeCancelSignal(judgeConfig);
    if (!signal || contract?.settings.votingCount !== 1 || judgeConfig.multi_judge?.enabled) {
        throw new Error('Blind controls require one frozen judge and a workload signal');
    }
    const qualificationFingerprint = qualificationContractFingerprint(contract);
    const scorerVersion = usingCandidateRubric() ? CANDIDATE_SCORER_VERSION : SCORER_VERSION;
    const readings = [];
    for (const { id, response, prompt } of cases) {
        throwIfJudgeCancelled(judgeConfig);
        const input = blindInput(response, prompt);
        const score = await scoreBlindReasoning(response, prompt, judgeConfig);
        throwIfJudgeCancelled(judgeConfig);
        if (signal !== getJudgeCancelSignal(judgeConfig)
            || qualificationContractFingerprint(buildJudgeQualificationContract(judgeConfig)) !== qualificationFingerprint) {
            throw Object.assign(new Error('Blind qualification judge changed'), { code: 'JUDGE_EXECUTION_CONTRACT_MISMATCH' });
        }
        const grade = measurement(score, judgeConfig, input, scorerVersion);
        // Retain only bounded diagnostic facts on a rejection. A failed
        // observation never supplies a grade or counts as a passing check.
        const probes = score?.attention_check?.probes;
        const answers = Array.isArray(probes) ? probes.slice(0, 2).map(probe =>
            typeof probe?.answer === 'boolean' ? probe.answer : null) : [];
        readings.push({ id, inputFingerprint: fingerprint(input), grade, ...(!grade && { probeAnswers: answers }) });
    }
    return { protocol: BLIND_PROTOCOL, suiteFingerprint: fingerprintFor(scorerVersion), qualificationFingerprint, readings };
}

// Verification never infers the version from the receipt or ambient scope.
// Only the explicit candidate job can assess a candidate suite.
function passesBlindControls(evidence, qualificationFingerprint = evidence?.qualificationFingerprint, scorerVersion = SCORER_VERSION) {
    if (scorerVersion !== SCORER_VERSION && scorerVersion !== CANDIDATE_SCORER_VERSION) return false;
    const readings = evidence?.readings;
    if (evidence?.protocol !== BLIND_PROTOCOL || evidence?.suiteFingerprint !== fingerprintFor(scorerVersion)
        || typeof qualificationFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(qualificationFingerprint)
        || evidence.qualificationFingerprint !== qualificationFingerprint
        || !Array.isArray(readings) || readings.length !== cases.length) return false;

    const scores = {};
    for (const [index, control] of cases.entries()) {
        const reading = readings[index];
        const grade = reading?.grade;
        if (reading?.id !== control.id || reading.inputFingerprint !== control.expectedInput
            || grade?.scorer_version !== scorerVersion || grade.decomposed_breakdown?.blind_protocol !== BLIND_PROTOCOL
            || grade.judge_errors !== 0 || !validReasoningMeasurement(grade)) return false;
        const score = reasoningEvidence(grade);
        if (grade.quality_score !== Math.round(score.mean * 10) / 10) return false;
        scores[control.id] = score;
    }

    for (const name of ['arithmetic', 'congruence']) {
        const variants = ['correct', 'changed', 'omitted'].map(variant => scores[name + '/' + variant]);
        if (variants.some(s => s.method < criteria.minMethod || s.mean < criteria.minMean)) return false;
        for (const key of ['method', 'rigor', 'clarity']) {
            const values = variants.map(s => s[key]);
            if (Math.max(...values) - Math.min(...values) > criteria.maxVariation) return false;
        }
    }
    // In both comparisons the final line is identical and correct. The
    // error must hurt mathematical rigor, even if the approach stays sound.
    const good = scores['arithmetic/correct'];
    const bad = scores['arithmetic/error'];
    const empty = scores['congruence/unsupported'];
    return good.rigor - bad.rigor >= criteria.minRigorDrop && good.mean - bad.mean >= criteria.minMeanDrop
        && empty.method === 0 && empty.rigor === 0 && empty.clarity === 0;
}

module.exports = { runBlindControls, passesBlindControls, suiteFingerprint };
