'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const Result = require('../../../models/BenchmarkResult');
const { rankingReplays } = require('./numericAnswerReplay');
const { SCORER_VERSION } = require('../scoring/scorerVersion');

// One snapshot of accepted replacements per board read. Every calculation,
// including the parallel coverage, performance and paired evidence queries,
// must see the same selection. The generation ledger and unrelated callers
// continue to read the immutable attempts.
const reads = new AsyncLocalStorage();

async function readRanking(options, read) {
    if (options.evidence === 'generations') return reads.run(null, read);
    const [replacements, native] = await Promise.all([
        rankingReplays(),
        Result.distinct('quality_cohort_fingerprint', { scorer_version: SCORER_VERSION,
            quality_cohort_fingerprint: { $type: 'string', $ne: '' } })
    ]);
    // Unscored failures and exhausted budgets have no scorer version. Keep
    // their denominators only within a current generation cohort.
    const ids = replacements.map(r => r.id);
    const filter = { $or: [
        // A failed probe disqualifies the machine verdict even if its
        // replacement is absent or later revoked. A recorded human score
        // (including zero) takes precedence over the judge's evidence.
        { scorer_version: SCORER_VERSION, $or: [
            { 'attention_check.passed': { $ne: false } },
            { human_score: { $type: 'number' }, human_review_status: { $ne: 'rejected' },
                $expr: { $eq: ['$human_score', '$quality_score'] } }
        ] },
        { scorer_version: null, quality_cohort_fingerprint: { $in: native },
            quality_score: null, composite_score: null, deterministic_score: null, subjective_score: null }
    ] };
    // Versioned historical grades are already outside the filter, and
    // a current repair starts with a failed check. Recheck that partition
    // on the live document so a concurrent human correction wins.
    const prefix = [{ $match: filter }];
    if (ids.length) {
        // Both branches use the very same generation document. Overlay only
        // grade fields. Never synthesize latency, a second attempt or a new
        // generation date, or feed the original score into the new cohort.
        prefix.push({ $unionWith: { coll: Result.collection.name, pipeline: [
            { $match: { _id: { $in: ids }, success: true, excluded_from_leaderboard: { $ne: true },
                $or: [{ scorer_version: { $ne: SCORER_VERSION } }, { 'attention_check.passed': false }],
                infra_error: { $ne: true }, human_score: null, human_reviewed_at: null,
                human_review_status: null, judge_quality_score: null } },
            { $replaceWith: { $mergeObjects: ['$$ROOT', { $arrayElemAt: [
                { $literal: replacements.map(r => r.fields) }, { $indexOfArray: [ids, '$_id'] }
            ] }] } }
        ] } });
    }
    const { stages, pending } = await require('./numericRanking').rankingAdjustments(replacements);
    prefix.push(...stages);
    return reads.run({ prefix, pending, cohorts: new Set(replacements.map(r => r.fields.quality_cohort_fingerprint)) }, read);
}

function aggregate(pipeline, ...args) {
    const scope = reads.getStore();
    return Result.aggregate(scope ? [...scope.prefix, ...pipeline] : pipeline, ...args);
}

function replayCohorts() {
    return reads.getStore()?.cohorts || new Set();
}

function pendingNumeric(row) {
    return (reads.getStore()?.pending || []).filter(p => p.model === row.model && p.host === row.host
        && p.cohort === row.qualityCohortFingerprint).map(p => p.question);
}

module.exports = { readRanking, aggregate, replayCohorts, pendingNumeric };
