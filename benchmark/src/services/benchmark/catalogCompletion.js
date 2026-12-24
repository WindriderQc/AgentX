'use strict';

const BenchmarkBatch = require('../../../models/BenchmarkBatch');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const { fingerprint } = require('../../../../shared/workerContract');
const { buildPromptFingerprint, normalizeBatchTargets } = require('../../../../shared/benchmarkTargetContract');
const { loadCatalogPrompts } = require('./promptComparison');
const { loadCoverageSets, qualityCoverageMatch, catalogProgress } = require('./catalogProgress');
const { cohortFingerprintForBatch } = require('./qualityCohort');

function refuse(message, statusCode = 409, grading) {
    throw Object.assign(new Error(message), { statusCode, code: 'BENCHMARK_CATALOG_COMPLETION', grading });
}

function validateSelection(input, confirmed) {
    const fields = confirmed ? ['model', 'host', 'cohort', 'token'] : ['model', 'host', 'cohort'];
    const bounded = input != null && Object.hasOwn(input, 'limit');
    if (!input || Object.keys(input).length !== fields.length + Number(bounded)
        || fields.some(key => typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 500)
        || !/^[a-f0-9]{64}$/.test(input.cohort) || (confirmed && !/^[a-f0-9]{64}$/.test(input.token))) {
        refuse('Select an exact model, host and series from the ranking.', 400);
    }
    if (!bounded) return;
    // A bad cap must never become an unrestricted request. Only the query
    // string uses text; the JSON confirmation carries the exact integer.
    const limit = !confirmed && typeof input.limit === 'string' && /^[1-9]\d{0,2}$/.test(input.limit)
        ? Number(input.limit) : input.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        refuse('Choose a batch size between 1 and 100 questions.', 400);
    }
    return limit;
}

// Order the whole catalog before skipping settled questions. Even a long
// sequence of one-question runs rotates through domains and finishes the
// quick sample before proceeding to the rest of the same catalog.
function nextPrompts(catalog, done, limit) {
    const counts = new Map();
    return [...catalog].sort(([a], [b]) => a.localeCompare(b)).map(([key, prompt]) => {
        const group = JSON.stringify([prompt.inCore, prompt.category]);
        const round = counts.get(group) || 0;
        counts.set(group, round + 1);
        return { key, prompt, round };
    }).filter(item => !done.has(item.key))
        .sort((a, b) => Number(b.prompt.inCore) - Number(a.prompt.inCore)
            || a.round - b.round || String(a.prompt.category).localeCompare(String(b.prompt.category)))
        .slice(0, limit).map(item => item.prompt);
}

// A completion runs one target. Its comparison roster comes from a terminal
// original batch, never from the browser or a subsequent one-target completion.
async function sourceBatches(cohorts) {
    const sources = new Map();
    if (!cohorts.length) return sources;
    const rows = await BenchmarkBatch.find({
        quality_cohort_fingerprint: { $in: cohorts }, catalog_completion: null,
        status: { $in: ['completed', 'stopped', 'failed', 'interrupted'] },
        judge_status: { $ne: 'running' }, authority_state: 'authoritative',
        'inference_contract_campaign.candidates.0': { $exists: true },
        'judge_config.execution_contract': { $exists: true }
    }).select('quality_cohort_fingerprint targets judge_config execution_config execution_mode inference_contract_campaign')
        .sort({ started_at: -1, _id: -1 }).lean();
    for (const source of rows) {
        const cohort = source.quality_cohort_fingerprint;
        if (sources.has(cohort)) continue;
        try {
            const judge = source.judge_config;
            const candidates = source.inference_contract_campaign.candidates;
            const targets = normalizeBatchTargets({ targets: source.targets });
            if (!judge?.execution_contract?.artifact?.digest || judge.target?.executionKind !== 'ollama'
                || !source.execution_config || targets.length !== candidates.length
                || !targets.every(t => t.executionKind === 'ollama' && t.tier === 'local'
                    && candidates.some(c => c.host === t.host && c.model === t.model && c.artifactDigest))) continue;
            // Rebuilding with today's scorer also rejects stale generations.
            if (await cohortFingerprintForBatch(source, judge) !== cohort) continue;
            sources.set(cohort, { ...source, targets });
        } catch {
            // Historical, incomplete contracts stay visible but cannot authorize work.
        }
    }
    return sources;
}

async function resumableCohorts(cohorts) {
    return new Set((await sourceBatches(cohorts)).keys());
}

function rosterFor(targets) {
    const hosts = new Map();
    for (const { host, model } of targets) {
        if (!hosts.has(host)) hosts.set(host, []);
        hosts.get(host).push(model);
    }
    return [...hosts];
}

function pendingFilter({ model, host, cohort }, fingerprints) {
    return {
        model, host, quality_cohort_fingerprint: cohort, success: true, scoring_method: 'pending',
        excluded_from_leaderboard: { $ne: true }, infra_error: { $ne: true },
        prompt_fingerprint: { $in: fingerprints }
    };
}

// Review one batch at a time. The browser receives a receipt for the exact
// pending rows, never a client-editable list of results or judge overrides.
async function pendingPlan({ model, host, cohort }, remaining, limit) {
    const selection = { model, host, cohort };
    const filter = pendingFilter(selection, remaining.map(([key]) => key));
    const rows = await BenchmarkResult.find(filter).select('batch_id').sort({ _id: 1 }).lean();
    if (!rows.length) return null;
    const batches = [...new Set(rows.map(row => String(row.batch_id)).filter(id => /^[a-f0-9]{24}$/.test(id)))];
    const preview = { ...selection, limit, batches, pending: rows.length };
    const batch = await BenchmarkBatch.findOne({
        _id: { $in: batches }, quality_cohort_fingerprint: cohort, authority_state: 'authoritative',
        status: { $in: ['completed', 'stopped', 'failed', 'interrupted'] },
        judge_status: { $ne: 'running' }, 'judge_config.target.executionKind': 'ollama',
        'judge_config.multi_judge.enabled': { $ne: true }
    }).select('judge_config execution_config inference_contract_campaign').sort({ _id: 1 }).lean();
    if (!batch || !batch.judge_config?.execution_contract?.artifact?.digest
        || await cohortFingerprintForBatch(batch, batch.judge_config) !== cohort) return { preview };
    const batchId = String(batch._id);
    const ids = rows.filter(row => String(row.batch_id) === batchId).slice(0, limit).map(row => String(row._id));
    const token = fingerprint({ ...selection, limit, batchId, ids });
    return {
        preview: { ...preview, batchId, count: ids.length, token, judgeHost: batch.judge_config.host },
        scope: { ...selection, ids }
    };
}

async function remainder(input) {
    const { model, host, cohort } = input;
    const source = (await sourceBatches([cohort])).get(cohort);
    const target = source?.targets.find(t => t.host === host && t.model === model);
    if (!target) refuse('This series has no compatible local batch with the current grading protocol.');
    const catalog = await loadCatalogPrompts();
    const sets = await loadCoverageSets([cohort], catalog);
    const evidence = sets.get(cohort)?.get(model + '@@' + host);
    if (!evidence?.graded.size) refuse('No current scored questions in this series. Start a new benchmark.');
    const done = evidence.covered;
    const remaining = [...catalog].filter(([key]) => !done.has(key))
        .sort((a, b) => a[1].level - b[1].level || a[0].localeCompare(b[0]));
    if (!remaining.length) refuse('This model already covers the current catalog in this series.');
    return { source, target, catalog, evidence, done, remaining };
}

async function confirmPendingGrading(batchId, input) {
    const limit = validateSelection(input, true);
    const { remaining } = await remainder(input);
    const plan = await pendingPlan(input, remaining, limit);
    if (!plan?.scope || plan.preview.batchId !== batchId || plan.preview.token !== input.token) {
        refuse('Pending answers changed. Check the ranking before grading.');
    }
    return plan.scope;
}

async function planCompletion(input, confirmed = false) {
    const limit = validateSelection(input, confirmed);
    const { model, host, cohort } = input;
    const { source, target, catalog, evidence, done, remaining } = await remainder(input);
    const pending = await pendingPlan(input, remaining, limit);
    if (pending) refuse('Answers are awaiting grading. Finish grading and refresh the ranking first.', 409, pending.preview);
    const progress = catalogProgress(catalog, evidence);
    const { missing } = progress;
    const prompts = limit ? nextPrompts(catalog, done, limit) : remaining.map(([, prompt]) => prompt);
    const promptIds = prompts.map(prompt => prompt.id);
    const testCount = promptIds.length;
    const sourceId = String(source._id);
    const token = fingerprint({ model, host, cohort, sourceId,
        ...(limit && { limit, promptIds }),
        catalog: [...catalog].map(([key, p]) => [key, p.id]).sort(), done: [...done].sort() });
    if (confirmed && token !== input.token) refuse('Coverage or the catalog changed. Review the updated remainder.');
    const selection = { model, host, cohort, token, ...(limit && { limit }) };
    return {
        preview: { ...selection, ...progress, targets: [{ model, host, missing }], testCount },
        selection,
        source,
        body: {
            targets: [target],
            levels: [...new Set(prompts.map(p => p.level))].sort((a, b) => a - b),
            prompt_ids: promptIds,
            judge_config: source.judge_config,
            execution_config: { ...source.execution_config, repeats: 1, early_stop_enabled: false },
            execution_mode: source.execution_mode,
            run_name: `Resume ranking · ${testCount} of ${missing} missing`,
            tags: ['catalog-completion']
        }
    };
}

// Re-read after library synchronization and admission. A stale confirmation
// can only fail, never expand into a different set or an unrestricted run.
async function freezeCompletion(selection, targets, prompts, executionConfig, judgeConfig) {
    const { body, source } = await planCompletion(selection, true);
    if (targets.length !== 1 || targets[0].model !== selection.model || targets[0].host !== selection.host
        || prompts.length !== body.prompt_ids.length || prompts.some((p, i) => String(p._id) !== body.prompt_ids[i])
        || executionConfig.repeats !== 1 || executionConfig.early_stop_enabled !== false
        || await cohortFingerprintForBatch({ ...source, execution_config: executionConfig }, judgeConfig) !== selection.cohort) {
        refuse('Batch settings or the judge no longer match this series.');
    }
    return { ...selection, sourceBatchId: String(source._id), roster: rosterFor(source.targets) };
}

// Run under the native host claim. The real inference snapshot for the
// original roster must reproduce the cohort before even one answer is made.
// On resume only this batch's own settled cells can be skipped by checkpoint.
async function verifyCompletionRun(completion, batchId, targets, prompts, actualCohort) {
    const { model, host, cohort } = completion;
    if (cohort !== actualCohort || targets.length !== 1 || targets[0].host !== host || targets[0].model !== model) {
        refuse('The active artifacts, runtime, judge or generation settings changed. Cannot extend this series.');
    }
    const catalog = await loadCatalogPrompts();
    const keys = prompts.map(buildPromptFingerprint);
    if (!keys.length || keys.some((key, i) => catalog.get(key)?.id !== String(prompts[i]._id))) {
        refuse('A selected question changed. Refresh the ranking.');
    }
    const covered = await BenchmarkResult.exists({
        ...qualityCoverageMatch([cohort], catalog), model, host, batch_id: { $ne: batchId },
        prompt_fingerprint: { $in: keys }
    });
    if (covered) refuse('Another batch already covered part of this selection. Refresh the ranking.');
    if (await BenchmarkResult.exists({ ...pendingFilter(completion, keys), batch_id: { $ne: batchId } })) {
        refuse('Answers are awaiting grading. Finish grading and refresh the ranking first.');
    }
}

module.exports = { planCompletion, confirmPendingGrading, resumableCohorts, freezeCompletion, verifyCompletionRun };
