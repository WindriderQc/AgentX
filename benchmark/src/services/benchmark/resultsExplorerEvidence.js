'use strict';

const { diagnoseJson } = require('../scoring/jsonDiagnostics');
const { diagnoseAnswer, hasUsableAnswer } = require('../scoring/answerDiagnostics');

const DAY_MS = 24 * 60 * 60 * 1000;

const RESULTS_EXPLORER_EVIDENCE_POLICY = Object.freeze({
    basis: 'timestamp',
    recent_max_age_days: 30,
    aging_max_age_days: 90
});

const EVIDENCE_ERAS = new Set(['recent', 'aging', 'historical', 'undated']);

function normalizeAsOf(asOf) {
    const value = asOf instanceof Date ? asOf : new Date(asOf ?? Date.now());
    return Number.isFinite(value.getTime()) ? value : new Date();
}

function getEvidenceEra(timestamp, asOf = Date.now()) {
    const recordedAt = timestamp instanceof Date ? timestamp : new Date(timestamp);
    if (!timestamp || !Number.isFinite(recordedAt.getTime())) {
        return {
            evidence_era: 'undated',
            evidence_age_days: null,
            evidence_recorded_at: null
        };
    }

    const reference = normalizeAsOf(asOf);
    const elapsedMs = Math.max(0, reference.getTime() - recordedAt.getTime());
    const ageDays = Math.ceil(elapsedMs / DAY_MS);
    const recentCutoff = RESULTS_EXPLORER_EVIDENCE_POLICY.recent_max_age_days * DAY_MS;
    const agingCutoff = RESULTS_EXPLORER_EVIDENCE_POLICY.aging_max_age_days * DAY_MS;

    let era = 'historical';
    if (elapsedMs <= recentCutoff) era = 'recent';
    else if (elapsedMs <= agingCutoff) era = 'aging';

    return {
        evidence_era: era,
        evidence_age_days: ageDays,
        evidence_recorded_at: recordedAt.toISOString()
    };
}

// Keep private snapshots and free-form metadata out of both explorer responses.
// The grade after a correction may differ from today's grade (e.g. human review).
function projectScoreHistory(history) {
    if (!Array.isArray(history)) return undefined;
    const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
    const grade = value => Number.isFinite(value) && value >= 0 && value <= 10;
    return history.filter(entry => grade(entry?.quality_score)).map(entry => {
        const at = entry.carried_at;
        const date = at instanceof Date || typeof at === 'string' ? new Date(at) : null;
        return {
            scorer_version: version(entry.scorer_version),
            quality_score: entry.quality_score,
            composite_score: Number.isFinite(entry.composite_score) ? entry.composite_score : null,
            quality_cohort_fingerprint: typeof entry.quality_cohort_fingerprint === 'string'
                && /^[a-f0-9]{64}$/.test(entry.quality_cohort_fingerprint) ? entry.quality_cohort_fingerprint : null,
            target_scorer_version: version(entry.target_scorer_version),
            target_quality_score: grade(entry.target_quality_score) ? entry.target_quality_score : null,
            carried_at: Number.isFinite(date?.getTime()) ? date.toISOString() : null,
            rules: Array.isArray(entry.rules) ? entry.rules.filter(rule => typeof rule === 'string'
                && /^(numeric_replay|\d+\.\d+\.\d+:secondary_bounds)$/.test(rule)) : []
        };
    });
}

function projectResultsExplorerEvidence(result = {}, asOf = Date.now()) {
    const check = hasUsableAnswer(result) && diagnoseJson(result);
    const answer = !check && diagnoseAnswer(result);
    return {
        ...result,
        scorer_history: projectScoreHistory(result.scorer_history),
        ...(check && { json_diagnostics: check }),
        ...(answer && { answer_diagnostics: answer }),
        ...getEvidenceEra(result.timestamp, asOf),
        legacy_scoring: result.composite_formula === 'legacy'
    };
}

function getEvidenceEraFilter(era, asOf = Date.now()) {
    if (!EVIDENCE_ERAS.has(era)) return null;

    const reference = normalizeAsOf(asOf);
    const recentCutoff = new Date(
        reference.getTime() - RESULTS_EXPLORER_EVIDENCE_POLICY.recent_max_age_days * DAY_MS
    );
    const historicalCutoff = new Date(
        reference.getTime() - RESULTS_EXPLORER_EVIDENCE_POLICY.aging_max_age_days * DAY_MS
    );

    if (era === 'recent') return { timestamp: { $gte: recentCutoff } };
    if (era === 'aging') {
        return { timestamp: { $gte: historicalCutoff, $lt: recentCutoff } };
    }
    if (era === 'historical') return { timestamp: { $lt: historicalCutoff } };
    return { $nor: [{ timestamp: { $type: 'date' } }] };
}

function combineMongoFilters(baseFilter = {}, extraFilter = {}) {
    if (!baseFilter || Object.keys(baseFilter).length === 0) return extraFilter;
    if (!extraFilter || Object.keys(extraFilter).length === 0) return baseFilter;
    return { $and: [baseFilter, extraFilter] };
}

module.exports = {
    RESULTS_EXPLORER_EVIDENCE_POLICY,
    EVIDENCE_ERAS,
    getEvidenceEra,
    getEvidenceEraFilter,
    projectResultsExplorerEvidence,
    combineMongoFilters
};
