/**
 * BenchmarkPrompt schema round-trip for `structured_text`
 * output contracts.
 *
 * Background
 * ----------
 * Before the Mixed subschema, `output_contract.type` was a strict enum
 *   ['number_only', 'exact', 'regex', 'json_schema', 'none']
 * that did not include 'structured_text', and the subschema declared
 * no `word_count` / `sentence_count` / `must_include` / `must_not_include`
 * fields. On `insertMany`, Mongoose silently stripped every structured_text
 * contract in `benchmark/data/benchmark-prompts.json`, so the downstream
 * format-compliance scorer saw no contract and returned `format_score = null`
 * on R007 / R010 / R029.
 *
 * The fix replaces the subschema with `Schema.Types.Mixed` so the contract
 * round-trips verbatim. This test proves the round-trip holds via a real
 * in-memory Mongo save + findOne cycle (not just instance coercion), and
 * also covers the sibling fix: `BenchmarkResult.format_gated` persists.
 */

const mongoose = require('mongoose');
const mongoOptions = require('../../../shared/testing/mongoOptions');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../config/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

const BenchmarkPrompt = require('../../models/BenchmarkPrompt');
const BenchmarkResult = require('../../models/BenchmarkResult');
const { seedPrompts } = require('../../src/services/benchmark/init');

let mongoServer;

beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), mongoOptions);
});

afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
});

afterEach(async () => {
    await BenchmarkPrompt.deleteMany({});
    await BenchmarkResult.deleteMany({});
});

describe('BenchmarkPrompt — structured_text output_contract round-trip', () => {
    test('output_contract path is declared as Mixed (not strict subschema)', () => {
        const path = BenchmarkPrompt.schema.path('output_contract');
        expect(path).toBeDefined();
        // Mixed paths register as instance 'Mixed' in Mongoose 7
        expect(path.instance).toBe('Mixed');
    });

    test('structured_text contract with word_count + must_include round-trips intact', async () => {
        const contract = {
            type: 'structured_text',
            word_count: { min: 45, max: 60 },
            must_include: ['test']
        };

        const saved = await BenchmarkPrompt.create({
            name: 'roundtrip-structured-text-0150',
            prompt: 'Write a short paragraph that mentions the word "test" in 45-60 words.',
            level: 3,
            category: 'instruction',
            output_contract: contract
        });

        const fetched = await BenchmarkPrompt.findById(saved._id).lean();
        expect(fetched).toBeTruthy();
        expect(fetched.output_contract).toBeDefined();
        expect(fetched.output_contract).not.toBeNull();

        // All three declared subfields must round-trip.
        expect(fetched.output_contract.type).toBe('structured_text');
        expect(fetched.output_contract.word_count).toEqual({ min: 45, max: 60 });
        expect(fetched.output_contract.must_include).toEqual(['test']);
    });

    test('structured_text contract with sentence_count + must_not_include round-trips', async () => {
        const contract = {
            type: 'structured_text',
            sentence_count: { min: 3, max: 5 },
            must_not_include: ['banned', 'forbidden']
        };

        const saved = await BenchmarkPrompt.create({
            name: 'roundtrip-sentence-count-0150',
            prompt: 'Write 3-5 sentences about clouds without using the words banned or forbidden.',
            level: 2,
            category: 'creative',
            output_contract: contract
        });

        const fetched = await BenchmarkPrompt.findById(saved._id).lean();
        expect(fetched.output_contract.type).toBe('structured_text');
        expect(fetched.output_contract.sentence_count).toEqual({ min: 3, max: 5 });
        expect(fetched.output_contract.must_not_include).toEqual(['banned', 'forbidden']);
    });

    test('legacy number_only contract still round-trips (no regression)', async () => {
        const contract = {
            type: 'number_only',
            allow_latex: true,
            description: 'single numeric answer'
        };

        const saved = await BenchmarkPrompt.create({
            name: 'roundtrip-number-only-0150',
            prompt: 'What is 2 + 2?',
            level: 1,
            category: 'math',
            output_contract: contract
        });

        const fetched = await BenchmarkPrompt.findById(saved._id).lean();
        expect(fetched.output_contract.type).toBe('number_only');
        expect(fetched.output_contract.allow_latex).toBe(true);
        expect(fetched.output_contract.description).toBe('single numeric answer');
    });

    test('insertMany preserves structured_text — matches the seeder path', async () => {
        // Mirror how src/services/benchmark/init.js#seedPrompts feeds records
        // from benchmark-prompts.json into BenchmarkPrompt.insertMany. This is
        // the exact call site that was stripping fields before the Mixed subschema.
        const records = [
            {
                name: 'seed-strucured-0150-A',
                prompt: 'Write 100 words.',
                level: 5,
                category: 'creative',
                output_contract: {
                    type: 'structured_text',
                    word_count: { min: 95, max: 105 }
                }
            },
            {
                name: 'seed-strucured-0150-B',
                prompt: 'List three items.',
                level: 2,
                category: 'instruction',
                output_contract: {
                    type: 'structured_text',
                    must_include: ['one', 'two', 'three'],
                    sentence_count: { min: 3, max: 3 }
                }
            }
        ];

        await BenchmarkPrompt.insertMany(records);

        const a = await BenchmarkPrompt.findOne({ name: 'seed-strucured-0150-A' }).lean();
        const b = await BenchmarkPrompt.findOne({ name: 'seed-strucured-0150-B' }).lean();

        expect(a.output_contract.word_count).toEqual({ min: 95, max: 105 });
        expect(b.output_contract.must_include).toEqual(['one', 'two', 'three']);
        expect(b.output_contract.sentence_count).toEqual({ min: 3, max: 3 });
    });

    test('seedPrompts syncs library output contracts onto existing prompt rows', async () => {
        await BenchmarkPrompt.create({
            name: 'Capital City Recall',
            prompt: 'What is the capital of France?',
            level: 1,
            category: 'knowledge',
            expected_answer: 'Paris',
            expected_tokens: 20,
            scoring_type: 'knowledge',
            deterministic_scoring: {
                type: 'exact',
                case_sensitive: false
            }
        });

        await seedPrompts();

        const fetched = await BenchmarkPrompt.findOne({ name: 'Capital City Recall' }).lean();
        expect(fetched.prompt).toBe('Answer with only the city name: What is the capital of France?');
        expect(fetched.output_contract).toEqual({
            type: 'exact',
            template: 'Paris'
        });
        expect(fetched.evaluation_authority).toBe('deterministic');
    });

    test('seeding loads the same ten focused prompts with terminal deterministic scoring on restart', async () => {
        const focused = require('../../data/benchmark-prompts-focused.json');
        const names = focused.map(prompt => prompt.name).sort();
        const readFocused = () => BenchmarkPrompt.find({ name: { $in: names } }).sort({ name: 1 }).lean();
        await seedPrompts();
        const first = await readFocused();
        expect(first.map(prompt => prompt.name)).toEqual(names);
        expect(first.every(prompt => prompt.scoring_plan === 'deterministic' && prompt.deterministic_scoring.strict)).toBe(true);

        await seedPrompts();
        const second = await readFocused();
        expect(second.map(prompt => prompt._id)).toEqual(first.map(prompt => prompt._id));
    });

    test('seedPrompts lifts a stored executable authority back to the catalog judge authority', async () => {
        await BenchmarkPrompt.create({
            name: 'Concurrent Scheduler Refactor',
            prompt: 'stale scheduler prompt',
            level: 5,
            category: 'coding',
            scoring_type: 'coding',
            evaluation_authority: 'executable',
            executable_fixture_id: 'scheduler-dedup-refactor'
        });

        await seedPrompts();

        const fetched = await BenchmarkPrompt.findOne({ name: 'Concurrent Scheduler Refactor' }).lean();
        expect(fetched.evaluation_authority).toBe('judge');
        expect(fetched.executable_fixture_id).toBeNull();
    });

    test('executable evaluation authority requires a fixture id', async () => {
        await expect(BenchmarkPrompt.create({
            name: 'missing-executable-fixture',
            prompt: 'Change the repository.',
            level: 5,
            category: 'coding',
            evaluation_authority: 'executable'
        })).rejects.toThrow(/executable_fixture_id/);
    });
});

describe('BenchmarkResult — format_gated field (sibling fix)', () => {
    test('executable authority fields round-trip', async () => {
        const saved = await BenchmarkResult.create({
            model: 'test-model',
            host: 'http://localhost:11434',
            prompt: 'scheduler probe',
            success: true,
            evaluation_authority: 'executable',
            executable_fixture_id: 'scheduler-dedup-refactor'
        });

        const fetched = await BenchmarkResult.findById(saved._id).lean();
        expect(fetched.evaluation_authority).toBe('executable');
        expect(fetched.executable_fixture_id).toBe('scheduler-dedup-refactor');
    });

    test('format_gated path is declared on the schema', () => {
        const path = BenchmarkResult.schema.path('format_gated');
        expect(path).toBeDefined();
        expect(path.instance).toBe('Boolean');
    });

    test('format_gated defaults to null and persists true on round-trip', async () => {
        const saved = await BenchmarkResult.create({
            model: 'test-model',
            host: 'http://localhost:11434',
            prompt: 'structured output probe',
            success: true,
            format_gated: true
        });

        const fetched = await BenchmarkResult.findById(saved._id).lean();
        expect(fetched.format_gated).toBe(true);
    });

    test('format_gated absent in input persists as null (default)', async () => {
        const saved = await BenchmarkResult.create({
            model: 'test-model',
            host: 'http://localhost:11434',
            prompt: 'no gate probe',
            success: true
        });

        const fetched = await BenchmarkResult.findById(saved._id).lean();
        expect(fetched.format_gated).toBeNull();
    });
});

describe('Ranking and qualification suites on the persisted library', () => {
    const { getPrompts } = require('../../src/services/benchmark/init');
    const { promptSuites, validatePromptSuite } = require('../../src/services/benchmark/promptSuites');
    const BenchmarkTemplate = require('../../models/BenchmarkTemplate');

    test('binds prompt IDs for this installation and verifies the exact grading contracts', async () => {
        await seedPrompts();
        const { prompts, qualification_prompts: qualification, challenge_prompts: challenges,
            prompt_suites: suites, by_level: byLevel } = await getPrompts();
        const [core, nestor, challenge] = suites;
        expect(challenge).toMatchObject({ id: 'challenge-v1', count: 12, available: true, levels: [5] });
        expect(challenges.map(p => String(p._id)).sort()).toEqual([...challenge.prompt_ids].sort());
        expect([...prompts, ...qualification, ...Object.values(byLevel).flat()]
            .some(p => challenge.prompt_ids.includes(String(p._id)))).toBe(false);
        const challengeRequest = { prompt_suite: challenge.id, prompt_ids: challenge.prompt_ids, levels: [5] };
        await expect(validatePromptSuite(challengeRequest)).resolves.toBeUndefined();
        await expect(validatePromptSuite({ ...challengeRequest, prompt_ids: [...challenge.prompt_ids].reverse() }))
            .rejects.toMatchObject({ statusCode: 409 });
        for (const other of [core, nestor]) {
            await expect(validatePromptSuite({ prompt_ids: [challenge.prompt_ids[0], other.prompt_ids[0]] }))
                .rejects.toMatchObject({ statusCode: 400 });
        }
        challenges[0].expected_answer = '{}';
        await expect(validatePromptSuite(challengeRequest, challenges)).rejects.toMatchObject({ statusCode: 409 });
        expect(core).toMatchObject({ id: 'ranking-v2', count: 64, available: true, levels: [1, 2, 3, 4, 5] });
        expect(nestor).toMatchObject({ id: 'nestor-v1', count: 10, available: true, levels: [3, 4, 5] });
        expect(qualification.map(p => String(p._id)).sort()).toEqual([...nestor.prompt_ids].sort());
        expect(Object.values(byLevel).flat().length).toBe(prompts.length);
        expect([...prompts, ...Object.values(byLevel).flat()].some(p => nestor.prompt_ids.includes(String(p._id)))).toBe(false);
        const fixedCore = docs => promptSuites(docs)[0];
        const ids = core.prompt_ids;
        expect(new Set(ids).size).toBe(64);
        const members = ids.map(id => prompts.find(p => String(p._id) === id));
        expect(members.filter(p => p.reference_tests)).toHaveLength(6);
        expect(members.filter(p => p.deterministic_scoring?.type)).toHaveLength(22);
        expect(members[0].name).toBe('Redis Race Condition');
        expect(members.at(-1).name).toBe('Trace Aliased Nested Lists');
        expect(prompts.filter(p => !ids.includes(String(p._id)))).toHaveLength(101);
        const categories = new Set(members.map(p => p.category));
        expect(categories.size).toBe(8);
        for (const category of categories) {
            const levels = members.filter(p => p.category === category).map(p => p.level);
            expect(levels).toEqual(expect.arrayContaining([4, 5]));
            expect(Math.min(...levels)).toBeLessThan(4);
        }
        const request = { prompt_suite: core.id, prompt_ids: ids, levels: core.levels };
        expect(new BenchmarkTemplate({ config: request }).toObject().config).toMatchObject(request);
        await expect(validatePromptSuite(request)).resolves.toBeUndefined();
        await expect(validatePromptSuite({ levels: [1] })).resolves.toBeUndefined();
        for (const change of [{ prompt_ids: ids.slice(1) }, { prompt_ids: [...ids].reverse() },
            { levels: [1, 2] }, { depth_config: {} }, { prompt_suite: 'unknown' }, { prompt_suite: 'core-v1' },
            { prompt_suite: 'ranking-v1' }, { prompt_suite: nestor.id }]) {
            await expect(validatePromptSuite({ ...request, ...change }, members)).rejects.toMatchObject({ code: 'BENCHMARK_PROMPT_SUITE' });
        }
        expect(fixedCore([...members].reverse())).toEqual(core);
        expect(fixedCore(members.slice(1)).available).toBe(false);
        expect(fixedCore([...members, members[0]]).available).toBe(false);
        const altered = members.map(p => p.toObject());
        altered.find(p => p.reference_tests).reference_tests.cases.pop();
        expect(fixedCore(altered).available).toBe(false);
        const qualificationRequest = { prompt_suite: nestor.id, levels: nestor.levels, prompt_ids: nestor.prompt_ids };
        await expect(validatePromptSuite(qualificationRequest)).resolves.toBeUndefined();
        const mixed = { prompt_ids: [ids[0], nestor.prompt_ids[0]] };
        await expect(validatePromptSuite(mixed)).rejects.toMatchObject({ statusCode: 400 });
        await expect(validatePromptSuite({ prompt_ids: ids.slice(0, 2) })).resolves.toBeUndefined();
        qualification[0].deterministic_scoring.strict = false;
        const changed = [...members, ...qualification];
        expect(promptSuites(changed)[0]).toEqual(core);
        await expect(validatePromptSuite(qualificationRequest, changed)).rejects.toMatchObject({ statusCode: 409 });
        await seedPrompts();
        expect((await getPrompts()).prompt_suites).toEqual(suites);
    });
});

test('an empty object remains a required expected answer from library to stored result', async () => {
    const { executionApplies } = require('../../src/services/scoring/executionScoring');
    const { getPrompts } = require('../../src/services/benchmark/init');
    await seedPrompts();
    const { prompts } = await getPrompts();
    const coding = prompts.filter(p => p.reference_tests);
    expect(coding.length).toBeGreaterThan(0);
    for (const doc of coding) {
        expect(executionApplies(doc.toObject())).toBe(true);
    }
    const prompt = coding.find(p => p.name === 'Merge Frequency Maps');
    expect(prompt.toJSON().reference_tests.cases[0]).toHaveProperty('expected', {});
    const saved = await BenchmarkResult.create({
        model: 'candidate', host: 'http://localhost:11434', prompt: prompt.prompt,
        scoring_type: 'coding', prompt_category: 'coding',
        success: true, reference_tests: prompt.reference_tests
    });
    const snapshot = await BenchmarkResult.findById(saved._id).lean();
    expect(snapshot.reference_tests.cases[0]).toHaveProperty('expected', {});
    expect(executionApplies({ category: 'coding', reference_tests: snapshot.reference_tests })).toBe(true);
});
