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

const judge = { model: 'judge:latest', host: 'http://judge:11434', seed: 13, num_ctx: 8192 };
const artifact = { ...judge, hostId: 'judge', digest: 'qualified', runtimeFingerprint: 'runtime',
    identityQualified: true, registryQualified: true };
const inference = { version: 'agentx.inference-contract.v1', artifact, contextBudget: { windowTokens: judge.num_ctx } };
const responseData = response => ({ ok: true, status: 200, json: async () => ({ agentx_contract: inference, response }) });

beforeEach(() => {
    fetch.mockReset().mockImplementation(async (_url, options) => {
        const { prompt } = JSON.parse(options.body);
        if (prompt.includes('completely empty, with no characters at all')) return responseData('NO');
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
