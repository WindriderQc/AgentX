'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const Receipt = require('../../../models/BenchmarkNumericReplay');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { numericAssessment, needsProof, NUMERIC_POLICY } = require('./numericAssessment');
const { validateOriginalExecution } = require('./numericReasoningReplay');
const { validateSources } = require('./gradeReplayRequest');

const key = resultId => fingerprint([SCORER_VERSION, NUMERIC_POLICY, resultId]);

// The caller supplies immutable source identities only. Never trust a stored
// grade as an answer or consult a judge when the conclusion is ambiguous.
function buildEntry({ row, source, batch, prompt }) {
    const input = { row, source, batch, prompt, scorerVersion: SCORER_VERSION };
    const saved = require('./gradeReplay').validateGeneration(input);
    if (row.scorer_version !== '2.23.0' || row.scorer_version === SCORER_VERSION
        || row.infra_error || row.truncation?.input_truncated || row.truncation?.response_truncated
        || row.truncation?.truncation_invalidates_score || row.truncation?.done_reason === 'length'
        || saved.reference_tests != null || row.quality_score < 0 || row.quality_score > 10
        || (saved.scoring_type !== 'math' && (row.output_contract?.type !== 'number_only'
            || needsProof({ ...row, scoring_type: 'math' })))) {
        throw new Error('Unsupported numeric replay source');
    }
    validateOriginalExecution(input);
    const assessment = numericAssessment(row);
    if (assessment?.rule !== 'answer-only' || typeof assessment.correct !== 'boolean') {
        throw new Error('A single verified answer without a proof requirement is required');
    }
    return {
        _id: key(source.resultId), source, policy: NUMERIC_POLICY, scorerVersion: SCORER_VERSION,
        originalScorer: row.scorer_version, originalScore: row.quality_score, answerScore: assessment.answerScore
    };
}

async function loadInputs(sources) {
    async function index(model, key, projection) {
        const ids = [...new Set(sources.map(s => s[key]))];
        const rows = await model.find({ _id: { $in: ids } }, projection).lean();
        return new Map(rows.map(row => [String(row._id), row]));
    }
    const [results, batches, prompts] = await Promise.all([
        index(require('../../../models/BenchmarkResult'), 'resultId', { thinking: 0, judge_prompt: 0, judge_raw_response: 0 }),
        index(require('../../../models/BenchmarkBatch'), 'batchId'),
        index(require('../../../models/BenchmarkPrompt'), 'promptId')
    ]);
    return sources.map(source => ({ source, row: results.get(source.resultId),
        batch: batches.get(source.batchId), prompt: prompts.get(source.promptId) }));
}

function matches(entry, receipt) {
    return entry._id === receipt._id && entry.policy === receipt.policy && entry.scorerVersion === receipt.scorerVersion
        && entry.originalScorer === receipt.originalScorer && entry.originalScore === receipt.originalScore
        && entry.answerScore === receipt.answerScore && fingerprint(entry.source) === fingerprint(receipt.source);
}

// Preview and application re-read the same immutable generation bindings.
// An interrupted group can be resumed with its original digest, never by
// replacing an existing grade. The Mongo _id is unique even before indexing.
async function replayAnswers(sources, apply = null) {
    validateSources(sources);
    const entries = (await loadInputs(sources)).map(buildEntry);
    const digest = fingerprint(entries);
    if (apply !== null && apply !== digest) throw new Error('Numeric replay preview changed');
    const known = await Receipt.find({ _id: { $in: entries.map(e => e._id) } }).lean();
    const pending = entries.filter(entry => {
        const receipt = known.find(r => r._id === entry._id);
        if (receipt && !matches(entry, receipt)) throw new Error('Conflicting numeric replay receipt');
        return !receipt;
    });
    const inserted = [];
    if (apply !== null) {
        for (const entry of pending) {
            const write = await Receipt.updateOne({ _id: entry._id }, { $setOnInsert: entry }, { upsert: true });
            if (write.upsertedCount === 1) inserted.push(entry.source.resultId);
            else {
                const receipt = await Receipt.findById(entry._id).lean();
                if (!receipt || !matches(entry, receipt)) throw new Error('Concurrent numeric replay conflict');
            }
        }
    }
    return { digest, entries, inserted, existing: known.length };
}

const series = s => JSON.stringify([s.cohort, s.model, s.host, s.think]);

// Join only an unambiguous current regrade of this exact generation series.
// The fallback fingerprint never grants permission to resume a legacy batch.
function answerCohorts(qualified) {
    const map = new Map();
    for (const { source, fields } of qualified) {
        if (!source || fields.quality_cohort_fingerprint === source.cohort) continue;
        const group = series(source), fp = fields.quality_cohort_fingerprint;
        map.set(group, map.has(group) && map.get(group) !== fp ? null : fp);
    }
    return source => map.get(series(source))
        || fingerprint(['numeric-answer-only', source.cohort, SCORER_VERSION, NUMERIC_POLICY]);
}

async function rankingReplays(resultIds) {
    const { currentReplays, gradeFields } = require('./currentReplays');
    const [qualified, receipts] = await Promise.all([
        currentReplays(resultIds),
        Receipt.find({ scorerVersion: SCORER_VERSION, policy: NUMERIC_POLICY,
            ...(resultIds && { _id: { $in: resultIds.map(key) } }) }).lean()
    ]);
    const seen = new Set(qualified.map(r => String(r.id)));
    const candidates = receipts.filter(r => {
        try { validateSources([r.source]); } catch { return false; }
        return r._id === key(r.source.resultId) && !seen.has(r.source.resultId);
    });
    if (!candidates.length) return qualified;
    const cohort = answerCohorts(qualified);
    const inputs = await loadInputs(candidates.map(r => r.source));
    const replacements = [...qualified];
    for (const [i, input] of inputs.entries()) {
        let entry;
        try { entry = buildEntry(input); } catch { continue; }
        if (!matches(entry, candidates[i])) continue;
        const fields = gradeFields(input.row, cohort(input.source), {
            quality_score: entry.answerScore, deterministic_score: entry.answerScore,
            scoring_method: 'deterministic', deterministic_type: 'numeric',
            matched_expected: entry.answerScore === 10
        });
        replacements.push({ id: input.row._id, fields: { ...fields, judge_execution_contract: null,
            judge_reliable: null, judge_error: null, judge_errors: null, decomposed_breakdown: null } });
    }
    return replacements;
}

module.exports = { buildEntry, replayAnswers, rankingReplays, answerCohorts };
