'use strict';
jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../src/services/qualityScorer', () => ({ JUDGE_CONFIG: { model: 'fallback', num_ctx: null } }));
const { batchAdmissionScope, resolveBatchAdmissionScope } = require('../../../src/services/benchmark/batchAdmissionScope');

describe('batch admission scope', () => {
    const targets = [{ executionKind: 'ollama', host: 'http://exec:11434' }];
    const judge = { host: 'http://judge:11434', model: 'judge-27b' };
    const pins = entries => ({ hostPins: new Map([['http://judge:11434', entries]]) });
    describe('instance protection', () => {
        const saved = process.env;
        beforeEach(() => { process.env = { ...saved, AGENTX_BENCHMARK_PROTECTED_HOSTS: judge.host }; });
        afterEach(() => { process.env = saved; });
        const deps = { getDedicationStatuses: async () => [{ host: judge.host,
            pinnedModels: [{ model: judge.model, contextSize: 32768 }] }] };
        const refusal = { code: 'BENCHMARK_HOST_PROTECTED', statusCode: 409, admissionRefused: true };
        test('same model with a different window cannot replace the protected pin', async () => {
            await expect(resolveBatchAdmissionScope(targets, { ...judge, num_ctx: 8192 }, deps)).rejects.toMatchObject(refusal);
            await expect(resolveBatchAdmissionScope(targets, { ...judge, model: 'other' }, deps)).rejects.toMatchObject(refusal);
            await expect(resolveBatchAdmissionScope([{ ...judge }], judge, deps)).rejects.toMatchObject(refusal);
            await expect(resolveBatchAdmissionScope([{ host: judge.host + '/' }], judge, deps)).rejects.toMatchObject(refusal);
            await expect(resolveBatchAdmissionScope(targets, judge, { getDedicationStatuses: async () => [] })).rejects.toMatchObject(refusal);
        });
        test('only an exact shared judge can use the protected pin, including inherited context', async () => {
            for (const numCtx of [32768, null]) {
                await expect(resolveBatchAdmissionScope(targets, { ...judge, num_ctx: numCtx }, deps)).resolves.toMatchObject({
                    sharedHosts: [judge.host], judges: [{ ...judge, numCtx }]
                });
            }
        });
        test('no separate judge does not reserve or consult an unrelated protected host', async () => {
            const getDedicationStatuses = jest.fn();
            for (const config of [null, undefined, {}, { target: { executionKind: 'harness' } }]) {
                await expect(resolveBatchAdmissionScope(targets, config, { getDedicationStatuses }))
                    .resolves.toMatchObject({ hosts: [targets[0].host], sharedHosts: [], judges: [] });
            }
            expect(getDedicationStatuses).not.toHaveBeenCalled();
        });
        test('reserved mode refuses even a pinned shared judge and a judge-only replay', async () => {
            process.env.AGENTX_BENCHMARK_PROTECTED_MODE = 'reserved';
            for (const candidates of [targets, []]) {
                await expect(resolveBatchAdmissionScope(candidates, judge, deps)).rejects.toMatchObject(refusal);
            }
            await expect(resolveBatchAdmissionScope(targets, { host: 'http://elsewhere:11434' }, deps))
                .resolves.toMatchObject({ hosts: [targets[0].host, 'http://elsewhere:11434'] });
        });
        test('an unknown protection mode cannot silently permit a shared judge', async () => {
            process.env.AGENTX_BENCHMARK_PROTECTED_MODE = 'typo';
            await expect(resolveBatchAdmissionScope(targets, judge, deps))
                .rejects.toMatchObject({ code: 'BENCHMARK_PROTECTED_HOSTS_INVALID', admissionRefused: true });
        });
        test('invalid configuration fails closed before admission', async () => {
            process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = 'missing-scheme';
            await expect(resolveBatchAdmissionScope(targets, judge, deps))
                .rejects.toMatchObject({ code: 'BENCHMARK_PROTECTED_HOSTS_INVALID', admissionRefused: true });
        });
    });
    test('a local Hermes candidate reserves its pinned host even when a judge runs elsewhere', async () => {
        const native = { executionKind: 'harness', adapter: { name: 'hermes-native' }, tier: 'local', mode: 'native_agent',
            nativePolicy: { networkDestinations: ['http:exec:11434', 'ollama'] } };
        expect(batchAdmissionScope([native], judge, pins([judge.model]))).toEqual({
            kind: 'benchmark', hosts: ['http://exec:11434', judge.host], sharedHosts: [judge.host]
        });
        expect(batchAdmissionScope([native], { target: { executionKind: 'harness' } })).toEqual({
            kind: 'benchmark-cloud', hosts: ['http://exec:11434'], sharedHosts: []
        });
        expect(() => batchAdmissionScope([{ ...native, nativePolicy: { networkDestinations: ['ollama'] } }]))
            .toThrow('exactly one local execution host');
    });
    test('shares a separate local judge host whose pin is the judge, without changing the workload kind', () => {
        expect(batchAdmissionScope(targets, judge, pins(['judge-27b', 'bge-m3']))).toEqual({
            kind: 'benchmark', hosts: ['http://exec:11434', 'http://judge:11434'], sharedHosts: ['http://judge:11434']
        });
        expect(batchAdmissionScope(targets, judge, pins([])).sharedHosts).toEqual(['http://judge:11434']);
    });
    test('reserves a separate judge host whose pin is another model, or whose pins are unknown (#901)', () => {
        expect(batchAdmissionScope(targets, judge, pins(['resident-27b', 'bge-m3']))).toEqual({
            kind: 'benchmark', hosts: ['http://exec:11434', 'http://judge:11434'], sharedHosts: []
        });
        expect(batchAdmissionScope(targets, judge).sharedHosts).toEqual([]);
    });
    test('reads the pins only for a separate judge host, and reserves it when Core cannot say', async () => {
        const getDedicationStatuses = jest.fn(async () => [{ host: 'http://judge:11434/', pinnedModels: [{ model: 'judge-27b' }] }]);
        await expect(resolveBatchAdmissionScope(targets, judge, { getDedicationStatuses }))
            .resolves.toMatchObject({ sharedHosts: ['http://judge:11434'] });
        await expect(resolveBatchAdmissionScope(targets, {}, { getDedicationStatuses }))
            .resolves.toMatchObject({ sharedHosts: [] });
        expect(getDedicationStatuses).toHaveBeenCalledTimes(1);
        const unreachable = jest.fn(async () => { throw new Error('core unreachable'); });
        await expect(resolveBatchAdmissionScope(targets, judge, { getDedicationStatuses: unreachable }))
            .resolves.toMatchObject({ hosts: ['http://exec:11434', 'http://judge:11434'], sharedHosts: [] });
    });
    test('deduplicates co-located candidates and their default judge', () => {
        expect(batchAdmissionScope([...targets, ...targets])).toEqual({
            kind: 'benchmark', hosts: ['http://exec:11434'], sharedHosts: []
        });
    });
    test('includes a local judge for harness-only candidates', () => {
        expect(batchAdmissionScope([{ executionKind: 'harness', host: null }], judge, pins(['judge-27b'])))
            .toEqual({ kind: 'benchmark-cloud', hosts: ['http://judge:11434'], sharedHosts: ['http://judge:11434'] });
    });
    test('a harness judge changes kind without claiming its pseudo-host as Ollama', () => {
        expect(batchAdmissionScope(targets, {
            host: 'harness:test', target: { executionKind: 'harness' }
        })).toEqual({ kind: 'benchmark-cloud', hosts: ['http://exec:11434'], sharedHosts: [] });
    });
});
