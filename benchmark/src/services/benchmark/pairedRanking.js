'use strict';

// Paired, stratified bootstrap of the displayed quality score. Repeated
// measurements stay with their question, including their original weight.
// No pairing across partial manifests, modes or score scales.
const { createHash } = require('node:crypto');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const { calculateGeneralistScoreFromCategories } = require('./generalistScoreCalculator');
const { getProfileGeneralistParams } = require('./generalistScoreAggregation');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { qualityRankingStages } = require('./leaderboardBudget');
const { pairedDetails } = require('./pairedDetails');

const DRAWS = 2000;
const MIN_PAIRS = 32;
const cache = new Map();
const identity = row => JSON.stringify([row.model, row.host || '', row.qualityCohortFingerprint]);

function scoreSample(sample, side, weights, params, options) {
    const categories = Object.create(null);
    for (const question of sample) {
        const { category, level, sum, count, confidence, known } = question[side];
        const c = categories[category] ||= {
            sum: 0, count: 0, confidence: 0, known: 0, levels: [], attempted: true
        };
        c.sum += sum;
        c.count += count;
        c.confidence += confidence;
        c.known += known;
        c.levels.push(level);
    }
    for (const c of Object.values(categories)) {
        c.avg = c.sum / c.count;
        c.avg_confidence = c.known ? c.confidence / c.known : null;
    }
    return calculateGeneralistScoreFromCategories(categories, weights, params, options).generalistScore;
}

async function pairedInterval(left, right, weights, params, options) {
    if (!left || !right || left.size !== right.size || left.size < MIN_PAIRS) return null;
    const pairs = [];
    const strata = new Map();
    let wins = 0, losses = 0;
    for (const key of [...left.keys()].sort()) {
        const a = left.get(key), b = right.get(key);
        if (!b || a.category !== b.category || a.level !== b.level || !a.count || !b.count
            || !Number.isFinite(a.sum) || !Number.isFinite(b.sum)) return null;
        const stratum = JSON.stringify([a.category, a.level]);
        if (!strata.has(stratum)) strata.set(stratum, []);
        const pair = [a, b];
        pairs.push(pair);
        strata.get(stratum).push(pair);
        const diff = a.sum / a.count - b.sum / b.count;
        if (diff > 1e-9) wins++;
        if (diff < -1e-9) losses++;
    }
    // A singleton in every cell would repeat the observed score exactly.
    if (pairs.length - strata.size < 10) return null;
    const key = createHash('sha256').update(JSON.stringify([pairs, weights, params, options])).digest('hex');
    if (cache.has(key)) return cache.get(key);
    const compute = async () => {
        const grade = (sample, i) => scoreSample(sample, i, weights, params, options);
        const scores = [grade(pairs, 0), grade(pairs, 1)];
        const draws = [];
        const sample = new Array(pairs.length);
        let seed = 20261214;
        for (let i = 0; i < DRAWS; i++) {
            let cursor = 0;
            for (const cell of strata.values()) {
                for (let j = 0; j < cell.length; j++) {
                    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
                    sample[cursor++] = cell[Math.floor(seed / 4294967296 * cell.length)];
                }
            }
            draws.push(Math.round((grade(sample, 0) - grade(sample, 1)) * 10) / 100);
            if (i % 50 === 49) await yieldLoop();
        }
        draws.sort((a, b) => a - b);
        const low = draws[Math.floor(DRAWS * 0.025)], high = draws[Math.ceil(DRAWS * 0.975) - 1];
        const gap = Math.round((scores[0] - scores[1]) * 10) / 100;
        return { scores, low, high, unresolved: low <= 0 && high >= 0, wins, losses,
            ties: pairs.length - wins - losses, prompts: pairs.length, draws: DRAWS,
            gap, details: pairedDetails(pairs, grade, gap, strata) };
    };
    if (cache.size >= 96) cache.delete(cache.keys().next().value);
    const result = compute().catch(error => { cache.delete(key); throw error; });
    cache.set(key, result);
    return result;
}

function comparisonPairs(series) {
    const pairs = [];
    const standalone = new Map();
    for (const item of series) {
        if (!['on', 'off'].includes(item.reasoningMode) || !item.comparison.promptSet?.perPrompt) continue;
        const eligible = item.groups.filter(g => g.comparable);
        const leader = eligible[0]?.headline;
        if (!leader || !(leader.promptCoverage?.covered >= MIN_PAIRS)) continue;
        for (const group of eligible.slice(1)) {
            const peer = group.headline;
            if (peer.promptCoverage?.covered === leader.promptCoverage.covered &&
                peer.promptCoverage.sharedWithLeader === leader.promptCoverage.covered) {
                pairs.push({ peer, leader, sameSeries: true });
            }
        }
        // Complete standalone series can provide a descriptive check only.
        // No rank, tie group or authority is carried across protocols.
        if (eligible.length !== 1 || !leader.catalogProgress || leader.catalogProgress.missing !== 0
            || !leader.judgeModels?.length || !item.comparison.scorerFamily) continue;
        const key = JSON.stringify([item.reasoningMode, item.comparison.scorerFamily,
            [...leader.judgeModels].sort(), leader.tier]);
        if (!standalone.has(key)) standalone.set(key, []);
        standalone.get(key).push(leader);
    }
    for (const peers of standalone.values()) {
        const [leader, ...others] = peers.sort((a, b) => b.generalistScore - a.generalistScore);
        for (const peer of others) if (peer.model !== leader.model || peer.host !== leader.host) {
            pairs.push({ peer, leader, sameSeries: false });
        }
    }
    return pairs;
}

async function annotatePairedRanking(series, match, weights, { scoreField, difficultyPenaltyEnabled }) {
    for (const { groups } of series) {
        for (const { headline } of groups) headline.pairedScope = true;
    }
    if (scoreField !== 'quality_score') return;
    const pairs = comparisonPairs(series);
    if (!pairs.length) return;
    const cohorts = new Set(pairs.flatMap(p => [p.leader.qualityCohortFingerprint, p.peer.qualityCohortFingerprint]));
    const [rows, params] = await Promise.all([
        BenchmarkResult.aggregate([
            ...qualityRankingStages({ $and: [match, { quality_cohort_fingerprint: { $in: [...cohorts] },
                prompt_fingerprint: { $type: 'string' } }] }),
            { $match: { quality_score: { $gte: 0, $lte: 10 } } },
            { $group: {
                _id: { model: '$model', host: '$host', qualityCohortFingerprint: '$quality_cohort_fingerprint',
                    question: '$prompt_fingerprint' },
                category: { $first: '$prompt_category' }, level: { $first: '$prompt_level' },
                name: { $first: '$prompt_name' },
                minScore: { $min: '$quality_score' }, maxScore: { $max: '$quality_score' },
                duration: { $sum: '$latency' },
                timed: { $sum: { $cond: [{ $and: [{ $isNumber: '$latency' }, { $gt: ['$latency', 0] }] }, 1, 0] } },
                sum: { $sum: '$quality_score' }, count: { $sum: 1 },
                confidence: { $sum: '$judge_confidence' }, known: { $sum: { $cond: [{ $isNumber: '$judge_confidence' }, 1, 0] } }
            } }
        ], GENERALIST_AGGREGATION_OPTIONS),
        getProfileGeneralistParams()
    ]);
    const byEntry = new Map();
    for (const { _id, ...row } of rows) {
        const key = identity(_id);
        if (!byEntry.has(key)) byEntry.set(key, new Map());
        byEntry.get(key).set(_id.question, row);
    }
    for (const { peer, leader, sameSeries } of pairs) {
        const left = byEntry.get(identity(peer)), right = byEntry.get(identity(leader));
        if (left?.size !== peer.promptCoverage?.covered || right?.size !== leader.promptCoverage?.covered) continue;
        const result = await pairedInterval(left, right, weights, params, { scoreField, difficultyPenaltyEnabled });
        if (!result || result.scores[0] !== peer.generalistScore || result.scores[1] !== leader.generalistScore) continue;
        const { scores, ...summary } = result;
        peer.pairedComparison = { ...summary, sameSeries, reference: {
            model: leader.model, host: leader.host, cohort: leader.qualityCohortFingerprint
        } };
        if (sameSeries && result.unresolved) leader.unresolvedPeers = (leader.unresolvedPeers || 0) + 1;
    }
}

module.exports = { annotatePairedRanking, pairedInterval, comparisonPairs };
