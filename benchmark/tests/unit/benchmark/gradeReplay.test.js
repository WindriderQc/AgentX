'use strict';

// Exercise the native scorer and its routing. Neither the sandbox nor the
// judge transport can reach a live service in this suite.
jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('node-fetch', () => jest.fn());

const fetch = require('node-fetch');
const { createHash } = require('node:crypto');
const { buildOllamaTarget, buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
const Prompt = require('../../../models/BenchmarkPrompt');
const { promptManifest } = require('../../../src/services/benchmark/batchResumeEvidence');
const { cohortFingerprintForBatch } = require('../../../src/services/benchmark/qualityCohort');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { validateSource, replayGrade } = require('../../../src/services/benchmark/gradeReplay');
const { qualificationContractFingerprint, buildJudgeQualificationContract } = require('../../../src/services/benchmark/judgeQualificationContract');
const { validateReasoningSource, acceptedReasoningGrade, sourceFingerprint } = require('../../../src/services/benchmark/numericReasoningReplay');
const { regradedCohort } = require('../../../src/services/benchmark/currentReplays');
const { intentHash } = require('../../../src/services/benchmark/gradeReplayRequest');

const judge = { model: 'judge:latest', host: 'http://judge:11434', seed: 13, num_ctx: 8192 };
const artifact = { ...judge, hostId: 'judge', digest: 'qualified', runtimeFingerprint: 'runtime',
    identityQualified: true, registryQualified: true };
const inference = { version: 'agentx.inference-contract.v1', artifact, contextBudget: { windowTokens: judge.num_ctx } };
const responseData = response => ({ ok: true, status: 200, json: async () => ({ agentx_contract: inference, response }) });

beforeEach(() => {
    fetch.mockReset().mockImplementation(async (_url, options) => {
        const { prompt } = JSON.parse(options.body);
        if (prompt.includes('completely empty, with no characters at all') || prompt.includes('word PUBLISHED?')) return responseData('NO');
        if (prompt.includes('CONTRADICT the REFERENCE ANSWER')) return responseData('NO');
        if (prompt.includes('RATING: EXCELLENT')) return responseData('EXCELLENT');
        return responseData(prompt.includes('Answer ONLY one of') ? '0' : 'YES');
    });
});

async function setup(changes = {}, response = '19') {
    const task = new Prompt({ name: 'Total', level: 1, category: 'math', prompt: 'Calculate 11 + 8',
        expected_answer: '19', deterministic_scoring: { type: 'numeric', strict: true },
        evaluation_authority: 'deterministic', output_contract: { type: 'number_only' }, ...changes });
    const prompt = task.toObject({ flattenMaps: true });
    const model = 'candidate:latest';
    const host = 'http://compute:11434';
    const target = buildOllamaTarget(host, model);
    const candidate = { model, host, artifactDigest: 'stable', mode: { think: false, sendThink: true },
        execution: { num_predict: 2048, num_ctx: 4096 }, contract: { artifact: { digest: 'stable' } } };
    const batch = {
        _id: '1'.repeat(24), status: 'completed', judge_status: 'completed', authority_state: 'authoritative',
        host, models: [model], targets: [target], campaign_kind: 'model', prompt_manifest: promptManifest([task]),
        execution_config: { think: false }, inference_contract_campaign: { candidates: [candidate] },
        judge_config: { model: 'prior:latest', host: 'http://prior:11434' }
    };
    const cohort = await cohortFingerprintForBatch(batch, batch.judge_config, { scorerVersion: '2.23.0' });
    batch.quality_cohort_fingerprint = cohort;
    const row = {
        _id: '2'.repeat(24), batch_id: batch._id, model, host, model_digest: 'stable', execution_target: target,
        quality_cohort_fingerprint: cohort, execution_settings: { think: false, think_mode: 'final_only',
            num_predict: 2048, num_ctx: 4096, rankable_mode: true },
        success: true, response, thinking: 'private scratchpad', prompt_snapshot_embedded: true,
        prompt: prompt.prompt + '\n\nAnswer contract: be concise.', prompt_category: prompt.category,
        prompt_id: String(prompt._id), prompt_name: prompt.name, prompt_level: prompt.level,
        prompt_fingerprint: buildPromptFingerprint(prompt), scoring_type: prompt.category,
        scoring_plan: prompt.scoring_plan, evaluation_authority: prompt.evaluation_authority,
        expected_answer: prompt.expected_answer, reference_answer: prompt.reference_answer,
        output_contract: prompt.output_contract, judge_criteria: prompt.judge_criteria,
        deterministic_scoring: prompt.deterministic_scoring, reference_tests: prompt.reference_tests,
        scorer_version: '2.23.0', quality_score: 1, judge_model: batch.judge_config.model,
        needs_review: true, review_reason: 'Low prior confidence'
    };
    const source = { resultId: row._id, batchId: batch._id, promptId: row.prompt_id, cohort, host, model,
        think: false, promptFingerprint: row.prompt_fingerprint, responseSha256: createHash('sha256').update(response).digest('hex') };
    const judgeConfig = await freezeJudgeConfig(judge, { resolveContract: async () => inference });
    return { source, batch, row, prompt, judgeConfig, scorerVersion: SCORER_VERSION };
}

function coding() {
    return setup({
        category: 'coding', prompt: 'Write a function to add two integers.', expected_answer: 'Return their sum.',
        output_contract: undefined, deterministic_scoring: undefined, evaluation_authority: 'judge',
        reference_tests: { language: 'python', harness: 'function_calls', entry: 'add',
            cases: [{ id: 'sum', args: [1, 3], expected: 4 }] }
    }, 'def add(x, y):\n    return x + y');
}

async function numericSource(kind = 'local', question = 'Calculate 11 + 8. Show your work.', answer = '11 + 8 = 19.\nFinal answer: 19') {
    const input = await setup({ prompt: question, output_contract: undefined }, answer);
    const { row, prompt, batch, judgeConfig, source } = input;
    const { candidateKey } = require('../../../src/services/benchmark/inferenceContractSnapshot');
    const { model, host, model_digest: digest } = row;
    const qualification = buildJudgeQualificationContract(judgeConfig);
    input.qualificationFingerprint = qualificationContractFingerprint(qualification);
    input.purpose = 'numeric-reasoning-v2';
    input.blindQualification = 'blind-test';
    input.qualificationId = 'a'.repeat(24);
    row.prompt = prompt.prompt;
    row.truncation = { response_limit: row.execution_settings.num_predict };
    row.repeat_index = 0;
    const campaign = batch.inference_contract_campaign;
    const candidate = campaign.candidates[0];
    campaign.requestFingerprint = 'f'.repeat(64);
    candidate.key = candidateKey(host, model);
    candidate.contractFingerprint = 'b'.repeat(64);
    candidate.execution.sampling = { profile: 'controlled', seed: null };
    Object.assign(candidate.mode, { rankable: true, name: 'final_only' });
    candidate.contract = { version: 'agentx.inference-contract.v1',
        artifact: { digest, host, model, runtimeFingerprint: 'frozen', registryQualified: true, identityQualified: true },
        qualification: { qualified: true, exactArtifact: true }, snapshot: { fingerprint: candidate.contractFingerprint },
        contextBudget: { windowTokens: 4096, validatedWindowTokens: 4096, output: { reservedTokens: 2048 } } };
    Object.assign(row.execution_settings, { sampling_profile: 'controlled', seed: null, artifact_digest: digest,
        inference_contract_fingerprint: candidate.contractFingerprint, inference_contract_request_fingerprint: campaign.requestFingerprint });
    if (kind === 'subscription') subscriptionSource(input);
    const fields = { scorer_version: SCORER_VERSION, scoring_method: 'deterministic', deterministic_type: 'numeric', matched_expected: true,
        quality_score: 10, deterministic_score: 10, deterministic_pass: true, quality_breakdown: { overall: 10 } };
    if (kind !== 'historical') {
        batch.judge_config = judgeConfig;
        Object.assign(row, fields, { judge_qualification_contract: qualification, judge_execution_contract: judgeConfig.execution_contract,
            judge_host: judgeConfig.host, judge_model: judgeConfig.model });
    }
    const cohort = await cohortFingerprintForBatch(batch, batch.judge_config, { scorerVersion: row.scorer_version });
    row.quality_cohort_fingerprint = batch.quality_cohort_fingerprint = source.cohort = cohort;
    input.base = kind === 'historical' ? { ...fields, quality_cohort_fingerprint: regradedCohort(source, input) } : row;
    return input;
}

function subscriptionSource({ row, batch, source }) {
    const { normalizeBenchmarkTarget } = require('../../../../shared/benchmarkTargetContract');
    const { buildHarnessEnvelope } = require('../../../src/services/benchmark/harnessBrokerClient');
    const { fingerprint, projectWorkerReceiptPublic } = require('../../../../shared/workerContract');
    const target = normalizeBenchmarkTarget({ id: 'subscription', executionKind: 'harness', mode: 'isolated_model',
        model: row.model, provider: 'provider', modelVersion: 'v1', harness: { name: 'openclaw', version: '1' },
        tier: 'free_cloud', billing: 'included', adapter: { name: 'openclaw-subscription', version: '1' },
        profile: { id: 'profile-test', version: '1', fingerprint: 'a'.repeat(64) },
        api: { name: 'openclaw-model-sdk', version: '1' }, contextWindow: 4096, pricing: { kind: 'free' },
        catalogFingerprint: 'b'.repeat(64) });
    row.execution_target = target;
    batch.targets = [target];
    delete batch.inference_contract_campaign;
    row.model_digest = null;
    source.host = row.host = 'harness:openclaw';
    source.think = true;
    batch.execution_config = { think: true, sampling_profile: 'production', response_max_tokens: 2048, per_test_timeout_ms: 60000 };
    Object.assign(row.execution_settings, { seed: null, temperature: null, top_p: null, think: true, think_mode: 'on',
        sampling_profile: 'production', artifact_digest: null, inference_contract_fingerprint: target.profile.fingerprint });
    const envelope = buildHarnessEnvelope({ target, batchId: row.batch_id, cellId: [target.id, row.prompt_id, 0].join(':'),
        promptText: row.prompt, parameters: { thinking: true, maxTokens: 2048, timeoutMs: 60000 } });
    row.provider_usage = { durationMs: 5000, inputTokens: 8, outputTokens: 17, totalTokens: 25,
        costNanodollars: 0, turns: 1, toolCalls: 0 };
    row.execution_receipt = projectWorkerReceiptPublic({
        schema: 'agentx.worker-receipt/v1', schemaVersion: 1, executionProfile: 'portable', finalState: 'succeeded',
        identity: { harness: target.harness, adapter: target.adapter, api: target.api, environment: target.profile,
            provider: { name: target.provider, version: '1' }, model: { name: target.model, version: target.modelVersion } },
        fingerprints: { prompt: envelope.prompt.fingerprint, envelope: envelope.fingerprint,
            policies: envelope.policies.fingerprint, tools: envelope.tools.schemaFingerprint },
        execution: { source: 'openclaw', mode: 'model', modelCalls: 1, toolsExecuted: 0,
            modelVersionSource: 'not-observed', upstreamProvider: null, costSource: 'runtime-estimate',
            noMemory: true, noTools: true, noAgentPrompt: true, noRuntimeFallback: true, providerRoutingPinned: true,
            nativeReceiptFingerprint: 'b'.repeat(64), targetFingerprint: target.catalogFingerprint, contextFingerprint: 'a'.repeat(64),
            payloadFingerprint: 'c'.repeat(64), reasoningEffort: 'low', outputLimitMode: 'verified-usage', providerMaxOutputTokens: 8192 },
        usage: row.provider_usage, result: { contractSatisfied: true, fingerprint: fingerprint(row.response) }
    }, { envelope });
}

test.each(['local', 'historical', 'subscription'])('supplements one %s numeric match from the frozen visible answer', async kind => {
    const input = await numericSource(kind);
    const { base, row, source, purpose, qualificationFingerprint, scorerVersion } = input;
    const before = JSON.stringify(input);
    const score = await replayGrade(input);
    expect(score).toMatchObject({ scoring_method: 'decomposed', scoring_type: 'math', judge_reliable: true,
        quality_breakdown: { method: 10, rigor: 10, clarity: 10 }, attention_check: { passed: true } });
    for (const [, options] of fetch.mock.calls) {
        const body = JSON.parse(options.body);
        expect(body.model).toBe(judge.model);
        expect(body.prompt).not.toContain(row.response);
        expect(body.prompt).not.toContain('EXPECTED ANSWER:');
        expect(body.prompt).not.toContain('Final answer: 19');
        expect(body.prompt).not.toContain(row.thinking);
    }
    expect(JSON.stringify(input)).toBe(before);
    const grade = { resultId: source.resultId, promptId: source.promptId, responseSha256: source.responseSha256,
        score, originalScore: row.quality_score, originalScorer: row.scorer_version, sourceFingerprint: sourceFingerprint(input) };
    const job = { purpose, qualificationFingerprint, scorerVersion, qualificationId: 'a'.repeat(24), sources: [source],
        state: 'completed', runtimeReleased: true, reservations: [source.resultId + '/' + purpose],
        qualificationContract: score.judge_qualification_contract, judgeModel: judge.model, judgeHost: judge.host };
    job.intentHash = intentHash(job);
    const effective = { ...row, ...base };
    expect(validateReasoningSource({ ...input, base: effective })).toMatchObject({ prompt: row.prompt });
    expect(acceptedReasoningGrade(job, source, grade, row, effective)).toBe(true);
    for (const patch of [{ reservations: [] }, { runtimeReleased: false }, { purpose: undefined },
        { judgeHost: 'other' }, { intentHash: 'wrong' }, { qualificationContract: null }]) {
        expect(acceptedReasoningGrade({ ...job, ...patch }, source, grade, row, base)).toBe(false);
    }
    for (const patch of [{ attention_check: { passed: true } }, { judge_reliable: false }, { judge_qualification_contract: null },
        { judge_execution_contract: null }, { judge_window_chars: 1 },
        { quality_breakdown: { method: 11, rigor: 8, clarity: 8 } }, { quality_breakdown: { method: 8, clarity: 8 } }]) {
        expect(acceptedReasoningGrade(job, source, { ...grade, score: { ...score, ...patch } }, row, base)).toBe(false);
    }
    expect(acceptedReasoningGrade(job, source, grade, row, { ...base, deterministic_score: 0 })).toBe(false);
});

test.each([
    ['local', 'grade by another judge', o => { o.row.judge_host = 'other'; }],
    ['local', 'source settings', o => { o.row.execution_settings.inference_contract_fingerprint = 'different'; }],
    ['local', 'failed numeric check', o => { o.row.deterministic_pass = false; }],
    ['local', 'changed limit', o => { o.row.truncation.response_limit = 100; }],
    ['local', 'cohort', o => { o.batch.execution_config.temperature = 0.77; }],
    ['local', 'prompt suffix', o => { o.row.prompt += '\n\nExtra instructions'; }],
    ['local', 'truncation', o => { o.row.truncation = { done_reason: 'length' }; }],
    ['local', 'existing working', o => { o.row.quality_breakdown.rigor = 0; }],
    ['historical', 'missing replay', o => { o.base = null; }],
    ['historical', 'different replay judge', o => { o.qualificationFingerprint = 'e'.repeat(64); }],
    ['historical', 'human authority', o => { o.row.human_score = 0; }],
    ['historical', 'already judged', o => { o.base.scoring_method = 'decomposed'; }],
    ['subscription', 'absent receipt', o => { o.row.execution_receipt = null; }],
    ['subscription', 'target substitution', o => { o.row.execution_target.adapter.name = 'other'; }],
    ['subscription', 'provider change', o => { o.row.execution_receipt.identity.provider.name = 'other'; }],
    ['subscription', 'fallback', o => { o.row.execution_receipt.execution.noRuntimeFallback = false; }],
    ['subscription', 'effort', o => { o.row.execution_receipt.execution.reasoningEffort = 'high'; }],
    ['subscription', 'unsealed receipt', o => { delete o.row.execution_receipt.fingerprint; }],
    ['subscription', 'different result', o => {
        o.row.response = 'The final answer is 19';
        o.source.responseSha256 = createHash('sha256').update(o.row.response).digest('hex');
    }]
])('refuses %s reasoning replay with %s', async (kind, _reason, mutate) => {
    const input = await numericSource(kind);
    mutate(input);
    expect(() => validateReasoningSource(input)).toThrow(expect.objectContaining({ code: 'GRADE_REPLAY_SOURCE' }));
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
    expect(fetch).not.toHaveBeenCalled();
});

test('requires the requested working and a verified number, and cannot enter the ordinary replay path', async () => {
    for (const input of [await numericSource('local', 'Calculate 11 + 8.'), await numericSource('local', undefined, '21'),
        { ...await numericSource('subscription'), purpose: undefined }]) {
        await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
    }
    expect(fetch).not.toHaveBeenCalled();
});

test('a failed native proof probe requires a new probe even when the numeric answer matches', async () => {
    const input = await numericSource('local');
    delete input.purpose;
    Object.assign(input.row, { scoring_method: 'decomposed', correctness_source: 'deterministic',
        attention_check: { passed: false } });
    const before = JSON.stringify(input);
    await expect(replayGrade(input)).resolves.toMatchObject({ scoring_method: 'decomposed', attention_check: { passed: true },
        quality_breakdown: { method: 10, rigor: 10, clarity: 10 } });
    expect(JSON.stringify(input)).toBe(before);
});

test('failed attention on a reasoning supplement never publishes a grade', async () => {
    fetch.mockImplementation(async () => responseData('YES'));
    await expect(replayGrade(await numericSource())).rejects.toMatchObject({
        code: 'GRADE_REPLAY_SCORE', rejectionReason: 'attention_failed'
    });
});

test('replays deterministic scoring without producing a synthetic judge call or changing the original', async () => {
    const input = await setup();
    const before = JSON.stringify(input);
    await expect(replayGrade(input)).resolves.toMatchObject({ quality_score: 10, scorer_version: SCORER_VERSION,
        format_score: 10, deterministic_pass: true, scoring_method: 'deterministic', judge_model: null,
        judge_qualification_contract: null, needs_review: false, review_reason: null });
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).toBe(before);
});

test('keeps the quick JSON path independent of the judge', async () => {
    const input = await setup({ deterministic_scoring: undefined, output_contract: undefined,
        expected_answer: '{"count":19}' }, '{ "count": 19 }');
    await expect(replayGrade(input)).resolves.toMatchObject({ scoring_method: 'quick', quality_score: 10,
        judge_execution_contract: null });
    expect(fetch).not.toHaveBeenCalled();
});

test.each(['stopped', 'failed'])('accepts a verified answer in a terminal %s batch', async status => {
    const input = await setup();
    input.batch.status = status;
    expect(validateSource(input).prompt).toBe(input.row.prompt);
});

test.each([
    ['version', o => { o.scorerVersion = 'old'; }],
    ['source digest', o => { o.row.response = 'altered'; }],
    ['batch identity', o => { o.row.batch_id = 'another'; }],
    ['batch authority', o => { o.batch.authority_state = 'pending_reconciliation'; }],
    ['active batch', o => { o.batch.status = 'running'; }],
    ['judgment in flight', o => { o.batch.judge_status = 'running'; }],
    ['generation failure', o => { o.row.success = false; }],
    ['model digest', o => { o.row.model_digest = 'changed'; }],
    ['mode', o => { o.source.think = true; }],
    ['mode evidence', o => { o.row.execution_settings.think_mode = 'native'; }],
    ['context', o => { o.row.execution_settings.num_ctx *= 2; }],
    ['response budget', o => { o.row.execution_settings.num_predict /= 2; }],
    ['candidate', o => { o.row.model = 'other'; }],
    ['empty response', o => { o.row.response = ' '; }],
    ['truncated answer', o => { o.row.truncation = { response_truncated: true }; }],
    ['manual score of zero', o => { o.row.human_score = 0; }],
    ['human confirmation', o => { o.row.human_review_status = 'approved'; }],
    ['exclusion', o => { o.row.excluded_from_leaderboard = true; }],
    ['snapshot', o => { o.row.prompt_snapshot_embedded = false; }],
    ['rubric', o => { o.row.judge_criteria = ['different']; }],
    ['question', o => { o.prompt.prompt += '?'; }],
    ['catalog scoring change', o => { o.prompt.output_contract = { type: 'exact' }; }],
    ['format contract', o => { o.row.output_contract = null; }],
    ['deterministic rule', o => { o.row.deterministic_scoring = { type: 'numeric' }; }],
    ['manifest', o => { o.batch.prompt_manifest = []; }],
    ['prior cohort', o => { o.batch.execution_config.temperature = 0.777; }]
])('refuses changed or ineligible %s', async (_label, mutate) => {
    const input = await setup();
    mutate(input);
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
    expect(fetch).not.toHaveBeenCalled();
});

test('uses the frozen judge and the original visible answer on reference prompts', async () => {
    const input = await setup({
        category: 'reasoning', prompt: 'Name an even number.', expected_answer: 'An even number',
        scoring_plan: 'reference', reference_answer: 'Two is even.', judge_criteria: ['An even number is supplied'],
        output_contract: undefined, deterministic_scoring: undefined, evaluation_authority: 'judge'
    }, 'Two is an even number.');
    const result = await replayGrade(input);
    expect(result).toMatchObject({ scoring_method: 'reference', quality_score: 10, judge_reliable: true,
        judge_model: judge.model, judge_host: judge.host, judge_qualification_contract: { artifact: { digest: 'qualified' } } });
    expect(JSON.parse(result.judge_raw_response).calls.length).toBeGreaterThan(1);
    for (const [, options] of fetch.mock.calls) {
        const body = JSON.parse(options.body);
        expect(body.model).toBe(judge.model);
        expect(body.prompt).toContain(input.row.response);
        expect(body.prompt).not.toContain(input.row.thinking);
    }
});

test('recovers authored execution tests from the answer and uses the judge for secondary dimensions', async () => {
    const input = await coding();
    const runJob = jest.fn(async () => ({
        exit_code: 0, timed_out: false, duration_ms: 5, stdout: 'RESULT {"id":"sum","passed":true}\n', stderr: ''
    }));
    input.judgeConfig.codeRunner = { runJob };
    const grade = await replayGrade(input);
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(grade).toMatchObject({ correctness_source: 'executable', deterministic_score: 10,
        execution_result: { status: 'passed', total: 1 }, attention_check: { passed: true },
        scoring_method: 'decomposed', quality_breakdown: { correctness: 10 } });
});

test('never runs a changed fixture or replaces unavailable execution with a judge', async () => {
    const input = await coding();
    const runJob = jest.fn(async () => ({ status: 'runner_unavailable' }));
    input.judgeConfig.codeRunner = { runJob };
    const original = input.row.reference_tests;
    input.row.reference_tests = { ...original, entry: 'different' };
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
    expect(runJob).not.toHaveBeenCalled();
    input.row.reference_tests = original;
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SCORE' });
    expect(fetch).not.toHaveBeenCalled();
});

test.each(['YES', 'undecidable'])('rejects inattentive or unavailable judge (%s)', async answer => {
    const input = await setup({ deterministic_scoring: undefined, evaluation_authority: 'judge',
        expected_answer: 'Calculate the sum', output_contract: undefined }, 'The addition gives nineteen.');
    fetch.mockImplementation(async (_url, options) => responseData(
        JSON.parse(options.body).prompt.includes('Answer ONLY one of') ? '0' : answer));
    if (answer === 'YES') await expect(replayGrade(input)).rejects.toThrow(/attention check/);
    else await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SCORE' });
    expect(fetch).toHaveBeenCalled();
});

test('stops before scoring on authority loss', async () => {
    const input = await setup();
    input.judgeConfig.cancelSignal = AbortSignal.abort();
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'BENCHMARK_BATCH_STOPPED' });
    expect(fetch).not.toHaveBeenCalled();
});

test('rejects execution-only fallback when the judge fails after the code ran', async () => {
    const input = await coding();
    input.judgeConfig.codeRunner = { runJob: jest.fn(async () => ({
        exit_code: 0, timed_out: false, duration_ms: 5, stdout: 'RESULT {"id":"sum","passed":true}\n', stderr: ''
    })) };
    fetch.mockImplementation(async () => responseData('undecidable'));
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SCORE', rejectionReason: 'invalid_score' });
    expect(input.judgeConfig.codeRunner.runJob).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalled();
});

async function failedProbe() {
    const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('../../../src/services/benchmark/judgeQualificationContract');
    const input = await setup({ deterministic_scoring: undefined, evaluation_authority: 'judge',
        expected_answer: 'Calculate the sum', output_contract: undefined }, 'The addition gives nineteen.');
    const { batch, row, source, judgeConfig } = input;
    batch.judge_config = judgeConfig;
    const cohort = await cohortFingerprintForBatch(batch, judgeConfig);
    source.cohort = batch.quality_cohort_fingerprint = cohort;
    const contract = buildJudgeQualificationContract(judgeConfig);
    input.qualificationFingerprint = qualificationContractFingerprint(contract);
    Object.assign(row, { scorer_version: SCORER_VERSION, quality_cohort_fingerprint: cohort, scoring_method: 'decomposed',
        judge_host: judgeConfig.host, judge_model: judgeConfig.model, judge_qualification_contract: contract,
        attention_check: { passed: false }, quality_score: 10 });
    return input;
}

test('only an explicit failed probe permits same-scorer repair from the original judge', async () => {
    const input = await failedProbe();
    const before = JSON.stringify(input);
    expect(validateSource(input).prompt).toBe(input.row.prompt);
    expect(() => validateSource({ ...input, qualificationFingerprint: 'a'.repeat(64) })).toThrow('not repairable');
    const score = await replayGrade(input);
    expect(score).toMatchObject({ scoring_method: 'decomposed', attention_check: { passed: true },
        scorer_version: SCORER_VERSION, judge_qualification_contract: input.row.judge_qualification_contract });
    expect(fetch).toHaveBeenCalled();
    expect(JSON.stringify(input)).toBe(before);
});

test.each([
    ['passing probe', i => { i.row.attention_check.passed = true; }],
    ['needs review without probe', i => { i.row.attention_check = null; }],
    ['unknown probe', i => { i.row.attention_check.passed = null; }],
    ['different judge', i => { i.row.judge_model = 'different'; }],
    ['different judge host', i => { i.row.judge_host = 'http://other'; }],
    ['different settings', i => { i.judgeConfig.seed++; }],
    ['missing qualification contract', i => { i.row.judge_qualification_contract = null; }],
    ['human correction', i => { i.row.human_score = 0; }]
])('a same-scorer retry cannot select for a better verdict (%s)', async (_reason, change) => {
    const input = await failedProbe();
    change(input);
    await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
    expect(fetch).not.toHaveBeenCalled();
});

test.each([['YES', 'attention_failed'], ['undecidable', 'attention_missing']])(
    'a second unusable probe (%s) has a bounded rejection reason', async (answer, rejectionReason) => {
        const input = await failedProbe();
        fetch.mockImplementation(async (_url, options) => {
            const { prompt } = JSON.parse(options.body);
            if (prompt.includes('completely empty, with no characters at all')) return responseData(answer);
            return responseData(prompt.includes('Answer ONLY one of') ? '0' : 'YES');
        });
        await expect(replayGrade(input)).rejects.toMatchObject({ code: 'GRADE_REPLAY_SCORE', rejectionReason });
    });

test('blind replay also accepts an incorrect, previously judged number with trusted generation evidence', async () => {
    const input = await numericSource('local', undefined, '11 + 8 = 19.\nFinal answer: 21');
    Object.assign(input.row, { scoring_method: 'decomposed', attention_check: { passed: true },
        quality_score: 3.5, deterministic_score: 1, matched_expected: false, deterministic_pass: false });
    const score = await replayGrade(input);
    expect(score.decomposed_breakdown).toMatchObject({ blind_protocol: 'blind-math/v2',
        blind_qualification: 'blind-test', blind_math_record: input.qualificationId });
    expect(input.row.quality_score).toBe(3.5);
    await expect(replayGrade({ ...input, blindQualification: null })).rejects.toMatchObject({ code: 'GRADE_REPLAY_SOURCE' });
});

test('wrong deterministic answers waiting for qualification can receive a blind reading later', async () => {
    const input = await numericSource('local', undefined, '11 + 8 = 19.\nFinal answer: 21');
    Object.assign(input.row, { quality_score: 0, deterministic_score: 0, matched_expected: false, deterministic_pass: false });
    expect(validateReasoningSource(input).scoring_type).toBe('math');
    const score = await replayGrade(input);
    expect(score.decomposed_breakdown.blind_qualification).toBe('blind-test');
    expect(input.row.quality_score).toBe(0);
});
