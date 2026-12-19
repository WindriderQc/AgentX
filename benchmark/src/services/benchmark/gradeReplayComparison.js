'use strict';

const { createHash } = require('node:crypto');
const Replay = require('../../../models/BenchmarkGradeReplay');
const Result = require('../../../models/BenchmarkResult');
const Batch = require('../../../models/BenchmarkBatch');
const Prompt = require('../../../models/BenchmarkPrompt');
const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
const { promptManifest } = require('./batchResumeEvidence');
const { qualificationContractFingerprint } = require('./judgeQualificationContract');
const { acceptedReplayGrade } = require('./gradeReplayEligibility');
const { qualifiedReplayJobs } = require('./currentReplays');
const { assessJudgeModels, modelFamily } = require('./judgeIndependence');
const { SCORER_VERSION } = require('../scoring/scorerVersion');

// Each row compares only its own intersection with one cloud series.
// The caller already checked the original and current judge records.
function compare({ replays, anchors, originals, batches, prompts, qualification, qualifiedIds = new Set([qualification.id]) }) {
    const scorerVersion = SCORER_VERSION;
    const judgeModel = qualification.judge_model;
    const contract = qualification.qualification_contract_fingerprint;
    const index = rows => new Map(rows.map(r => [String(r._id), r]));
    const results = index(originals);
    const runs = index(batches);
    const questions = index(prompts);
    function current(row) {
        if (!row?.success || row.excluded_from_leaderboard || row.infra_error || row.judge_error
            || row.human_reviewed_at || row.human_score != null || !Number.isFinite(row.quality_score)) return false;
        const q = questions.get(row.prompt_id);
        const run = runs.get(String(row.batch_id));
        return q && run?.authority_state === 'authoritative' && run.judge_status === 'completed'
            && run.quality_cohort_fingerprint === row.quality_cohort_fingerprint
            && row.prompt_fingerprint === buildPromptFingerprint(q)
            && run.prompt_manifest?.some(m => m.id === row.prompt_id && m.fingerprint === promptManifest([q])[0].fingerprint);
    }

    const matching = anchors.filter(r => current(r) && r.quality_cohort_fingerprint && r.scorer_version === scorerVersion
        && r.execution_target?.mode === 'isolated_model' && r.execution_receipt?.finalState === 'succeeded'
        && !r.execution_receipt?.violations?.length && r.attention_check?.passed !== false
        && modelFamily(r.model) && assessJudgeModels([r.model], [judgeModel], 1).authoritative
        && qualificationContractFingerprint(r.judge_qualification_contract) === contract);
    const first = matching[0];
    const common = new Map();
    for (const r of matching) {
        if (r.quality_cohort_fingerprint === first.quality_cohort_fingerprint && r.host === first.host && r.model === first.model
            && r.execution_settings?.think === first.execution_settings?.think && !common.has(r.prompt_id)) common.set(r.prompt_id, r);
    }
    const anchor = first ? { model: first.model, host: first.host, think: first.execution_settings?.think,
        count: common.size, cohort: first.quality_cohort_fingerprint } : null;
    const groups = new Map();
    for (const replay of replays) {
        if (replay.purpose || !['completed', 'partial'].includes(replay.state) || replay.runtimeReleased !== true || replay.scorerVersion !== scorerVersion
            || replay.qualificationFingerprint !== contract || !qualifiedIds.has(replay.qualificationId)
            || qualificationContractFingerprint(replay.qualificationContract) !== contract) continue;
        for (const grade of replay.grades) {
            const s = replay.sources.find(t => t.resultId === grade.resultId);
            const r = results.get(grade.resultId);
            if (!acceptedReplayGrade(replay, s, grade, r) || !current(r)
                || s.promptId !== r.prompt_id || s.promptFingerprint !== r.prompt_fingerprint
                || r.model !== s.model || r.host !== s.host || r.quality_cohort_fingerprint !== s.cohort
                || r.execution_settings?.think !== s.think
                || createHash('sha256').update(r.response || '').digest('hex') !== s.responseSha256) continue;
            const { model, host, cohort, think } = s;
            const key = JSON.stringify([model, host, cohort, think]);
            if (!groups.has(key)) groups.set(key, { model, host, cohort, think, seen: new Set(), items: [] });
            const group = groups.get(key);
            if (group.seen.has(s.promptId)) continue;
            group.seen.add(s.promptId);
            const ref = common.get(s.promptId);
            if (ref && ref.prompt_fingerprint === s.promptFingerprint) {
                group.items.push({ promptId: s.promptId, name: r.prompt_name, resultId: s.resultId, batchId: s.batchId,
                    originalScore: grade.originalScore, qualityScore: grade.score.quality_score,
                    anchorScore: ref.quality_score, anchorBatchId: String(ref.batch_id) });
            }
        }
    }
    return { anchor, scorerVersion, judgeModel, rows: [...groups.values()].map(({ seen, ...r }) => ({ ...r, graded: seen.size })) };
}

async function comparison() {
    const empty = { anchor: null, scorerVersion: SCORER_VERSION, judgeModel: null, rows: [] };
    const jobs = await Replay.find({ purpose: { $exists: false }, state: { $in: ['completed', 'partial'] },
        scorerVersion: SCORER_VERSION, runtimeReleased: true },
        'temporaryJudge intentHash restoration release sources scorerVersion state runtimeReleased judgeHost judgeModel qualificationId qualificationContract qualificationFingerprint '
        + 'grades.resultId grades.promptId grades.responseSha256 grades.rejected grades.originalScore grades.originalScorer '
        + 'grades.score.quality_score grades.score.scorer_version grades.score.scoring_method grades.score.judge_model '
        + 'grades.score.judge_host grades.score.judge_qualification_contract grades.score.judge_reliable grades.score.attention_check.passed')
        .sort({ finishedAt: -1, _id: -1 }).lean();
    if (!jobs.length) return empty;
    const qualified = await qualifiedReplayJobs(jobs);
    if (!qualified.length) return empty;
    const [current] = qualified;
    const replays = qualified.filter(job => job.judgeModel === current.judgeModel && job.judgeHost === current.judgeHost
        && job.qualificationFingerprint === current.qualificationFingerprint);
    const qualification = { judge_model: current.judgeModel, judge_host: current.judgeHost,
        qualification_contract_fingerprint: current.qualificationFingerprint };
    const fields = 'model host batch_id prompt_name prompt_id prompt_fingerprint quality_cohort_fingerprint execution_settings.think '
        + 'quality_score success excluded_from_leaderboard infra_error judge_error human_reviewed_at human_score';
    const [anchors, originals] = await Promise.all([
        Result.find({ 'execution_target.mode': 'isolated_model', 'execution_target.tier': 'free_cloud',
            'execution_target.billing': 'included', scorer_version: SCORER_VERSION, judge_model: qualification.judge_model },
        fields + ' scorer_version judge_qualification_contract execution_receipt.finalState execution_receipt.violations execution_target.mode attention_check.passed')
            .sort({ timestamp: -1, _id: -1 }).lean(),
        Result.find({ _id: { $in: replays.flatMap(r => r.sources.map(s => s.resultId)) } }, fields
            + ' response scorer_version scoring_method judge_model judge_host judge_qualification_contract attention_check.passed').lean()
    ]);
    const all = [...anchors, ...originals];
    const [batches, prompts] = await Promise.all([
        Batch.find({ _id: { $in: [...new Set(all.map(r => String(r.batch_id)))] } },
            'authority_state judge_status quality_cohort_fingerprint prompt_manifest').lean(),
        Prompt.find({ _id: { $in: [...new Set(all.map(r => r.prompt_id))] } })
    ]);
    return compare({ replays, anchors, originals, batches, qualifiedIds: new Set(replays.map(r => r.qualificationId)),
        prompts: prompts.map(p => p.toObject({ flattenMaps: true })), qualification });
}

module.exports = { comparison, compare };
