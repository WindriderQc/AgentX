'use strict';

jest.mock('../../../models/BenchmarkPrompt', () => ({ find: jest.fn() }));
jest.mock('../../../models/BenchmarkResult', () => ({ find: jest.fn() }));
const promptsModel = require('../../../models/BenchmarkPrompt');
const resultsModel = require('../../../models/BenchmarkResult');
const { buildOllamaTarget } = require('../../../../shared/benchmarkTargetContract');
const { pairKey } = require('../../../src/services/benchmark/resumeRevalidation');
const { promptManifest, loadResumePrompts, readCompletedCells } = require('../../../src/services/benchmark/batchResumeEvidence');

const prompt = { _id: 'p1', name: 'Shared name', prompt: 'One', expected_tokens: 64 };
const other = { _id: 'p2', name: 'Shared name', prompt: 'Two' };
const target = buildOllamaTarget('http://fixture:11434', 'model:1');

test('resume preserves the frozen prompt order regardless of catalog order', async () => {
    promptsModel.find.mockResolvedValue([other, prompt]);
    await expect(loadResumePrompts({ prompt_manifest: promptManifest([prompt, other]), total_tests: 2 }, [target]))
        .resolves.toEqual([prompt, other]);
});

test.each([[other], [{ ...prompt, expected_tokens: 128 }, other], [{ ...prompt, prompt: 'Edited' }, other]])(
    'resume refuses missing or changed prompt material %j', async (...rows) => {
        promptsModel.find.mockResolvedValue(rows);
        await expect(loadResumePrompts({ prompt_manifest: promptManifest([prompt, other]), total_tests: 2 }, [target]))
            .rejects.toMatchObject({ code: 'BENCHMARK_RESUME_PROMPT_DRIFT', statusCode: 409 });
    }
);

test('saved results settle exact cells without a checkpoint, even when prompts have the same name', async () => {
    const result = { model: target.model, host: target.host, repeat_index: 0, success: true, scoring_method: 'pending' };
    const rows = [{ ...result, _id: 'result1', prompt_id: prompt._id },
        { ...result, _id: 'duplicate', prompt_id: prompt._id, success: false },
        { ...result, _id: 'result2', prompt_id: other._id, scoring_method: 'deterministic' },
        { ...result, _id: 'wrong-host', host: 'http://other:11434', repeat_index: 1, prompt_id: prompt._id }];
    const query = { select: () => query, sort: () => query, lean: async () => rows };
    resultsModel.find.mockReturnValue(query);
    const settled = await readCompletedCells({ batchId: 'batch', prompts: [prompt, other],
        localTargets: [target], harnessTargets: [], executionConfig: { repeats: 2 } });
    expect(settled.completedPairs).toEqual([
        pairKey(target.model, prompt, 0, null, true), pairKey(target.model, other, 0, null, true)
    ]);
    expect(settled.failed).toBe(0);
    expect(settled.pendingJudge.map(row => row._id)).toEqual(['result1']);
});
