const mongoose = require('mongoose');

jest.mock('../../../config/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

jest.mock('../../../src/services/benchmark/benchmarkAuthorityReconciliation', () => ({
    enqueueAuthorityInvalidation: jest.fn(async () => ({ _id: 'reconciliation-test' })),
    waitForResultInvalidation: jest.fn(async () => ({ invalidated: true }))
}));

jest.mock('../../../src/services/benchmark/init', () => ({
    seedPrompts: jest.fn(async () => {})
}));

jest.mock('../../../src/services/benchmark/batchPlanner', () => ({
    buildExecutionPlan: jest.fn(() => ({
        plan: {
            exec_hosts: [],
            judge_model: 'test-judge',
            execution_config: {},
            total_models: 1,
            total_prompts: 1,
            categories: []
        },
        normalizedExecutionConfig: { repeats: 1 }
    }))
}));

jest.mock('../../../src/services/benchmark/harnessBrokerClient', () => ({
    createSpendGrant: jest.fn(async () => null),
    resolveHarnessTarget: jest.fn(async target => target)
}));

jest.mock('../../../src/clients/coreApiClient', () => ({
    getDedicationStatuses: jest.fn(async () => []),
    acquireWorkloadAdmission: jest.fn(async (workloadId, options = {}) => ({
        acquired: true,
        admissionId: `admission-${workloadId}`,
        generation: `generation-${workloadId}`,
        requestId: options.requestId,
        workloadId
    })),
    heartbeatWorkloadAdmission: jest.fn(async () => ({ heartbeat: true })),
    releaseWorkloadAdmission: jest.fn(async () => ({ released: true }))
}));

jest.mock('../../../src/services/benchmark/judgeExecutionContract', () => ({
    freezeJudgeConfig: jest.fn(async config => ({ ...config, num_ctx: config.num_ctx || 32768,
        execution_contract: { schema: 'agentx.benchmark-judge-execution/v1', num_ctx: config.num_ctx || 32768,
            artifact: { model: config.model, host: config.host, digest: 'a'.repeat(64), runtimeFingerprint: 'b'.repeat(64) } }
    }))
}));

const BenchmarkBatch = require('../../../models/BenchmarkBatch');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');
const coreApiClient = require('../../../src/clients/coreApiClient');
const { startBatch } = require('../../../src/services/benchmark/execution');
const { JUDGE_CONFIG } = require('../../../src/services/qualityScorer');
const { cohortFingerprintForBatch } = require('../../../src/services/benchmark/qualityCohort');

describe('startBatch prompt-scoped level persistence', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('refuses a direct launch that would shrink a protected judge before acquiring or writing anything', async () => {
        const saved = process.env;
        const host = 'http://judge:11434';
        process.env = { ...saved, AGENTX_BENCHMARK_PROTECTED_HOSTS: host };
        const save = jest.spyOn(BenchmarkBatch.prototype, 'save').mockResolvedValue({});
        coreApiClient.getDedicationStatuses.mockResolvedValueOnce([{
            host, pinnedModels: [{ model: 'resident', contextSize: 32768 }]
        }]);
        try {
            await expect(startBatch({ host: 'http://candidate:11434', models: ['candidate'], levels: [1],
                coverage_request_id: 'test-request', judge_config: { host, model: 'resident', num_ctx: 8192 } }))
                .rejects.toMatchObject({ code: 'BENCHMARK_HOST_PROTECTED', coverageCreationRefused: true });
            expect(coreApiClient.acquireWorkloadAdmission).not.toHaveBeenCalled();
            expect(require('../../../src/services/benchmark/init').seedPrompts).not.toHaveBeenCalled();
            expect(require('../../../src/services/benchmark/harnessBrokerClient').createSpendGrant).not.toHaveBeenCalled();
            expect(save).not.toHaveBeenCalled();
        } finally { process.env = saved; }
    });

    it('derives a non-empty valid level set from explicit prompts before the real model save boundary', async () => {
        const promptId = new mongoose.Types.ObjectId();
        jest.spyOn(BenchmarkPrompt, 'find').mockResolvedValue([{
            _id: promptId,
            name: 'Adversarial level four',
            prompt: 'Return a bounded answer.',
            level: 4,
            category: 'reasoning'
        }]);

        let savedBatch = null;
        jest.spyOn(BenchmarkBatch.prototype, 'save').mockImplementation(async function saveWithValidation() {
            const validationError = this.validateSync();
            if (validationError) throw validationError;
            savedBatch = this;
            return this;
        });

        const result = await startBatch({
            host: 'http://localhost:11434',
            models: ['candidate-model'],
            levels: [],
            prompt_ids: [promptId.toString()],
            run_name: 'prompt-scoped launch'
        });

        expect(result.batch_id).toBe(savedBatch._id.toString());
        expect(savedBatch.levels).toEqual([4]);
        expect(savedBatch.prompt_ids).toEqual([promptId.toString()]);
    });

    it('releases admission and creates no batch when judge identity cannot be frozen', async () => {
        require('../../../src/services/benchmark/judgeExecutionContract').freezeJudgeConfig
            .mockRejectedValueOnce(new Error('judge identity unavailable'));
        const save = jest.spyOn(BenchmarkBatch.prototype, 'save');
        await expect(startBatch({ host: 'http://exec:11434', models: ['candidate-model'], levels: [1] }))
            .rejects.toThrow('judge identity unavailable');
        expect(save).not.toHaveBeenCalled();
        expect(coreApiClient.releaseWorkloadAdmission).toHaveBeenCalledWith(expect.any(String));
    });

    it('attests non-start after coverage preparation fails before insert and releases its exact planned workload', async () => {
        require('../../../src/services/benchmark/judgeExecutionContract').freezeJudgeConfig
            .mockRejectedValueOnce(new Error('frozen judge unavailable'));
        const coverageBatchId = new mongoose.Types.ObjectId().toString();
        const save = jest.spyOn(BenchmarkBatch.prototype, 'save');
        await expect(startBatch({ coverage_request_id: 'fixture', coverageBatchId,
            host: 'http://exec:11434', models: ['candidate-model'], levels: [1] }))
            .rejects.toMatchObject({ coverageCreationRefused: true, message: 'frozen judge unavailable' });
        expect(save).not.toHaveBeenCalled();
        expect(coreApiClient.acquireWorkloadAdmission).toHaveBeenCalledWith(coverageBatchId, expect.objectContaining({ batchId: coverageBatchId }));
        expect(coreApiClient.releaseWorkloadAdmission).toHaveBeenCalledWith(coverageBatchId);
    });

    it('keeps a pre-insert failure uncertain if its native release was not acknowledged', async () => {
        const error = new Error('frozen judge unavailable');
        require('../../../src/services/benchmark/judgeExecutionContract').freezeJudgeConfig.mockRejectedValueOnce(error);
        coreApiClient.releaseWorkloadAdmission.mockResolvedValueOnce({ released: false });
        await expect(startBatch({ coverage_request_id: 'fixture', host: 'http://exec:11434',
            models: ['candidate-model'], levels: [1] })).rejects.toBe(error);
        expect(error.retainAdmission).toBe(true);
        expect(error.coverageCreationRefused).toBeUndefined();
    });

    it.each([true, false])('distinguishes explicit workload refusal (%s) from an invalid admission reply', async admissionRefused => {
        const error = Object.assign(new Error('workload admission'), { code: 'WORKLOAD_ADMISSION_REJECTED', admissionRefused });
        coreApiClient.acquireWorkloadAdmission.mockRejectedValueOnce(error);
        await expect(startBatch({ coverage_request_id: 'fixture', host: 'http://exec:11434', models: ['candidate-model'], levels: [1] }))
            .rejects.toBe(error);
        expect(error.coverageCreationRefused === true).toBe(admissionRefused);
        expect(coreApiClient.releaseWorkloadAdmission).not.toHaveBeenCalled();
    });

    it('retains the admission when an ambiguous batch insert cannot be compensated', async () => {
        jest.spyOn(BenchmarkPrompt, 'getByLevels').mockResolvedValue([{
            _id: new mongoose.Types.ObjectId(),
            name: 'Prompt',
            prompt: 'Return a bounded answer.',
            level: 1,
            category: 'reasoning'
        }]);
        jest.spyOn(BenchmarkBatch.prototype, 'save').mockRejectedValue(new Error('insert acknowledgement lost'));
        jest.spyOn(BenchmarkBatch, 'deleteOne').mockRejectedValue(new Error('compensation unavailable'));

        await expect(startBatch({
            host: 'http://localhost:11434',
            models: ['candidate-model'],
            levels: [1]
        })).rejects.toMatchObject({
            code: 'BATCH_CREATION_RECONCILIATION_PENDING',
            retainAdmission: true,
            compensationError: expect.any(Error)
        });

        expect(coreApiClient.releaseWorkloadAdmission).not.toHaveBeenCalled();
        expect(require('../../../src/services/benchmark/benchmarkAuthorityReconciliation')
            .enqueueAuthorityInvalidation).toHaveBeenCalledWith(expect.objectContaining({
                kind: 'batch_invalidation', phase: 'batch creation'
            }));
    });

    it('runs native targets through the ordinary batch and preserves the separate model judge', async () => {
        jest.spyOn(BenchmarkPrompt, 'getByLevels').mockResolvedValue([{
            _id: new mongoose.Types.ObjectId(), name: 'Prompt', prompt: 'Return a bounded answer.', level: 1, category: 'reasoning'
        }]);
        let saved;
        jest.spyOn(BenchmarkBatch.prototype, 'save').mockImplementation(async function () {
            expect(this.validateSync()).toBeUndefined(); saved = this; return this;
        });
        const target = {
            id: 'openclaw-local', executionKind: 'harness', mode: 'native_agent', tier: 'local', provider: 'ollama',
            model: 'local-model', modelVersion: 'local-model', harness: { name: 'openclaw', version: '1' },
            adapter: { name: 'adapter', version: '1' }, profile: { id: 'native', version: '1', fingerprint: 'a'.repeat(64) },
            api: { name: 'agent-exec', version: '1' }, contextWindow: 8192,
            capabilities: { candidate: true, judge: false }, pricing: null, catalogFingerprint: 'b'.repeat(64),
            nativePolicy: { tools: [], filesystemMode: 'workspace_write', allowedOperations: ['read'], networkDestinations: [], maxTurns: 5, maxToolCalls: 10 }
        };
        const result = await startBatch({ targets: [target], levels: [1], judge_config: { host: 'http://judge:11434', model: 'judge-model' } });
        expect(result.batch_id).toBe(saved._id.toString());
        expect(saved.campaign_kind).toBe('native_agent');
        expect(saved.targets[0].mode).toBe('native_agent');
        expect(saved.judge_config.target.mode).toBe('direct_model');
        await expect(startBatch({ targets: [target], levels: [1], judge_config: { target } })).rejects.toThrow('Only direct_model or isolated_model');
    });

    it('includes a separate judge host in the immutable launch admission', async () => {
        jest.spyOn(BenchmarkPrompt, 'getByLevels').mockResolvedValue([{
            _id: new mongoose.Types.ObjectId(), name: 'Prompt',
            prompt: 'Return a bounded answer.', level: 1, category: 'reasoning'
        }]);
        jest.spyOn(BenchmarkBatch.prototype, 'save').mockImplementation(async function () { return this; });

        await startBatch({
            host: 'http://exec:11434', models: ['candidate-model'], levels: [1],
            judge_config: { host: 'http://judge:11434', model: 'judge-model' }
        });

        expect(coreApiClient.acquireWorkloadAdmission).toHaveBeenCalledWith(
            expect.any(String), expect.objectContaining({
                kind: 'benchmark', hosts: ['http://exec:11434', 'http://judge:11434']
            })
        );
    });

    it('keeps the judge reasoning the operator chose and gives it its own cohort', async () => {
        jest.spyOn(BenchmarkPrompt, 'getByLevels').mockResolvedValue([{
            _id: new mongoose.Types.ObjectId(), name: 'Prompt',
            prompt: 'Return a bounded answer.', level: 1, category: 'reasoning'
        }]);
        const saved = [];
        jest.spyOn(BenchmarkBatch.prototype, 'save').mockImplementation(async function () { saved.push(this); return this; });
        const launch = (judge_config) => startBatch({
            host: 'http://exec:11434', models: ['candidate-model'], levels: [1], judge_config
        });

        await launch({ host: 'http://judge:11434', model: 'judge-model' });
        await launch({ host: 'http://judge:11434', model: 'judge-model', think: false });
        await launch({ host: 'http://judge:11434', model: 'judge-model', think: true });
        await launch({ host: 'http://judge:11434', model: 'judge-model', num_predict: 16384, timeout: 300000 });

        expect(saved.map((batch) => batch.judge_config.think)).toEqual([false, false, true, false]);
        expect(saved[0].judge_config).toMatchObject({
            num_ctx: 32768, execution_contract: expect.objectContaining({ num_ctx: 32768 }),
            num_predict: JUDGE_CONFIG.num_predict, timeout: JUDGE_CONFIG.timeout,
            temperature: JUDGE_CONFIG.temperature, seed: JUDGE_CONFIG.seed, max_retries: JUDGE_CONFIG.max_retries,
        });
        expect(saved[1].quality_cohort_fingerprint).toBe(saved[0].quality_cohort_fingerprint);
        expect(saved[2].quality_cohort_fingerprint).not.toBe(saved[0].quality_cohort_fingerprint);
        expect(saved[3].quality_cohort_fingerprint).not.toBe(saved[0].quality_cohort_fingerprint);
        for (const batch of saved) {
            expect(await cohortFingerprintForBatch(batch, batch.judge_config)).toBe(batch.quality_cohort_fingerprint);
        }
    });
});
