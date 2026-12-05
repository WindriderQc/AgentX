'use strict';

const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const BenchmarkResult = require('../../../models/BenchmarkResult');
const { fingerprint } = require('../../../../shared/workerContract');
const { buildPromptFingerprint, buildQualityCohortFingerprint } = require('../../../../shared/benchmarkTargetContract');
const { PROFILE_CONTRACT } = require('./qualityCohort');
const { SCORER_VERSION } = require('../scoring/scorerVersion');
const { pairKey, harnessPairKey, modelsOnMultipleHosts } = require('./resumeRevalidation');
const { samplePromptsByDepth } = require('./promptSampling');

const idOf = prompt => String(prompt._id || prompt.id);
const scope = (host, model) => JSON.stringify([String(host || '').replace(/\/+$/, '').toLowerCase(), model]);
const repeatCount = config => Math.max(1, Math.min(5, Number(config?.repeats) || 1));

function promptManifest(prompts) {
    return prompts.map(prompt => {
        const fields = prompt.toObject ? prompt.toObject({ flattenMaps: true }) : prompt;
        const { _id, __v, createdAt, updatedAt, created_at, updated_at, ...content } = fields;
        return { id: idOf(prompt), fingerprint: fingerprint(JSON.parse(JSON.stringify(content))) };
    });
}

function promptDrift() {
    return Object.assign(new Error('Cannot resume: the original prompt plan cannot be verified against the catalog. Start a new batch for the current prompts.'),
        { code: 'BENCHMARK_RESUME_PROMPT_DRIFT', statusCode: 409 });
}

async function loadResumePrompts(batch, targets) {
    const manifest = batch.prompt_manifest;
    const ids = manifest?.map(entry => entry.id) || batch.prompt_ids || [];
    let prompts;
    if (ids.length) {
        const documents = await BenchmarkPrompt.find({ _id: { $in: ids } });
        const byId = new Map(documents.map(prompt => [idOf(prompt), prompt]));
        if (ids.some(id => !byId.has(id))) throw promptDrift();
        prompts = ids.map(id => byId.get(id));
    } else {
        prompts = await BenchmarkPrompt.getByLevels(batch.levels);
        if (batch.depth_config && typeof batch.depth_config === 'object') prompts = samplePromptsByDepth(prompts, batch.depth_config);
        prompts.sort((a, b) => (a.level || 0) - (b.level || 0));
    }
    if (!prompts.length || prompts.length * targets.length * repeatCount(batch.execution_config) !== batch.total_tests) throw promptDrift();
    if (manifest?.length) {
        if (promptManifest(prompts).some((entry, index) => entry.fingerprint !== manifest[index].fingerprint)) throw promptDrift();
    } else {
        // Older batches have the original prompt fingerprints in the plan digest.
        // Rebuild both possible cohort inputs. Runtime resolution may have updated the saved cohort.
        const judge = batch.judge_config || {};
        const initialCohort = buildQualityCohortFingerprint({ scorerVersion: SCORER_VERSION, judgeTarget: judge.target,
            judgeThink: judge.think, judgeConfig: judge, executionConfig: batch.execution_config, profileContract: PROFILE_CONTRACT });
        const contract = { schema: 'agentx.benchmark-batch-contract/v1',
            promptFingerprints: prompts.map(buildPromptFingerprint).sort(),
            targetFingerprints: targets.map(target => target.fingerprint).sort(),
            repeats: repeatCount(batch.execution_config), campaignKind: batch.campaign_kind || 'model',
            executionMode: batch.execution_mode || 'latency' };
        if (![batch.quality_cohort_fingerprint, initialCohort].some(qualityCohortFingerprint =>
            fingerprint({ ...contract, qualityCohortFingerprint }) === batch.batch_contract_fingerprint)) throw promptDrift();
    }
    return prompts;
}

async function readCompletedCells({ batchId, prompts, localTargets, harnessTargets, executionConfig }) {
    const rows = await BenchmarkResult.find({ batch_id: batchId, scoring_method: { $ne: 'authority_invalidated' } })
        .select('host model prompt_id prompt_name prompt_fingerprint repeat_index execution_target.id success scoring_method judge_host')
        .sort({ timestamp: 1, _id: 1 }).lean();
    const byPromptId = new Map(prompts.map(prompt => [idOf(prompt), prompt]));
    const fingerprintById = new Map(prompts.map(prompt => [idOf(prompt), buildPromptFingerprint(prompt)]));
    const local = new Map(localTargets.map(target => [scope(target.host, target.model), target]));
    const harness = new Set(harnessTargets.map(target => target.id));
    const shared = modelsOnMultipleHosts(localTargets.map(target => [target.host, [target.model]]));
    const cells = new Map();
    for (const row of rows) {
        const prompt = byPromptId.get(String(row.prompt_id))
            || (!row.prompt_id && prompts.filter(item => item.name === row.prompt_name).length === 1
                ? prompts.find(item => item.name === row.prompt_name) : null);
        const repeat = row.repeat_index ?? 0;
        if (!prompt || (row.prompt_fingerprint && row.prompt_fingerprint !== fingerprintById.get(idOf(prompt)))
            || !Number.isInteger(repeat) || repeat < 0 || repeat >= repeatCount(executionConfig)) continue;
        const targetId = row.execution_target?.id;
        const isHarness = harness.has(targetId);
        const ollama = local.get(scope(row.host, row.model));
        if (!isHarness && (!ollama || (targetId && targetId !== ollama.id))) continue;
        const key = isHarness ? harnessPairKey(targetId, prompt, repeat, true)
            : pairKey(row.model, prompt, repeat, shared.has(row.model) ? row.host : null, true);
        // A prior recovery may have duplicated a cell. Keep one verdict, preferring a saved answer.
        const previous = cells.get(key);
        if (!previous || (row.success === true && (previous.success !== true
            || (previous.scoring_method === 'pending' && row.scoring_method !== 'pending')))) {
            cells.set(key, { ...row, prompt });
        }
    }
    const results = [...cells.values()];
    return { completedPairs: [...cells.keys()], failed: results.filter(row => row.success === false).length,
        pendingJudge: results.filter(row => row.success === true && row.scoring_method === 'pending') };
}

module.exports = { promptManifest, loadResumePrompts, readCompletedCells };
