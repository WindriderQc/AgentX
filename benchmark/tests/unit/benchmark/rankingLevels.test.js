'use strict';

const { createHash } = require('node:crypto');
const publicCatalog = [
    ...require('../../../data/benchmark-prompts.json'),
    ...require('../../../data/benchmark-prompts-hard.json')
];
const assignments = require('../../../data/ranking-levels-v1.json');
const { RANKING_LEVEL_VERSION, RANKING_LEVELS, rankingLevelFor } = require('../../../src/services/benchmark/rankingLevels');
const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');

test('each general prompt belongs to exactly one editorial level and the scale has no empty levels', () => {
    expect(RANKING_LEVELS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const assigned = Object.values(assignments).flat();
    expect(assigned).toHaveLength(165);
    expect(new Set(assigned.map(([, , name]) => name)).size).toBe(assigned.length);
    expect(assigned.slice().sort()).toEqual(publicCatalog.map(p => [p.category, p.level, p.name]).sort());
    const counts = RANKING_LEVELS.map(level =>
        publicCatalog.filter(p => rankingLevelFor(p) === level).length);
    expect(counts).toEqual([12, 19, 25, 25, 27, 17, 13, 13, 7, 7]);
});

test('the version pins the editorial mapping independently of catalog order or installation IDs', () => {
    const rows = publicCatalog.map(({ name, category, level }) =>
        [name, category, level, rankingLevelFor({ name, category, level })]).sort();
    const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    expect({ version: RANKING_LEVEL_VERSION, digest }).toEqual({
        version: 'editorial-v1',
        digest: 'fa7d425e3cdfdda3dd128727762a37e29963e8b0daa8f22e3fb618883cfc2646'
    });
});

test('lookup leaves each prompt, its execution level and its historical fingerprint intact', () => {
    for (const original of publicCatalog) {
        const p = Object.freeze({ ...original, _id: 'example-id' });
        const before = buildPromptFingerprint(p);
        expect(rankingLevelFor(p)).toBe(rankingLevelFor(original));
        expect(buildPromptFingerprint(p)).toBe(before);
    }
    const levels = publicCatalog.filter(p => p.level === 5).map(rankingLevelFor);
    expect(new Set(levels).size).toBeGreaterThan(1);
});

test('no guessed ranking level for unknown, custom, out-of-scope or mismatched prompts', () => {
    const item = { name: 'Basic Addition', category: 'math', level: 1 };
    expect(rankingLevelFor(item)).toBe(1);
    for (const p of [
        null, undefined, {}, { ...item, name: 'Unreviewed' }, { ...item, custom: true },
        { ...item, level: 2 }, { ...item, category: 'coding' },
        ...require('../../../data/benchmark-prompts-focused.json'),
        ...require('../../../data/benchmark-prompts-challenge.json')
    ]) {
        expect(rankingLevelFor(p)).toBeNull();
    }
});

test('the frozen ranking-v2 manifest spans all ten levels on the installed general catalog', async () => {
    const mongoose = require('mongoose');
    const { MongoMemoryServer } = require('mongodb-memory-server');
    const mongoOptions = require('../../../../shared/testing/mongoOptions');
    const { seedPrompts, getPrompts } = require('../../../src/services/benchmark/init');
    const { loadCatalogPrompts } = require('../../../src/services/benchmark/promptComparison');
    const db = await MongoMemoryServer.create();
    try {
        await mongoose.connect(db.getUri(), mongoOptions);
        await seedPrompts();
        const api = await getPrompts();
        const core = api.prompt_suites.find(s => s.id === 'ranking-v2');
        expect(core).toMatchObject({ available: true, count: 64, levels: [1, 2, 3, 4, 5] });
        const catalog = await loadCatalogPrompts();
        expect(catalog.size).toBe(165);
        expect(api.ranking_level_version).toBe(RANKING_LEVEL_VERSION);
        expect(api.ranking_levels).toEqual(Object.fromEntries(
            [...catalog.values()].map(p => [p.id, p.rankingLevel])
        ));
        expect(api.prompts.some(p => Object.hasOwn(p.toObject(), 'ranking_level'))).toBe(false);
        const members = [...catalog.values()].filter(p => p.inCore);
        expect(members.map(p => p.id).sort()).toEqual([...core.prompt_ids].sort());
        const counts = RANKING_LEVELS.map(level => members.filter(p => p.rankingLevel === level).length);
        expect(counts).toEqual([3, 6, 11, 10, 13, 4, 6, 5, 3, 3]);
    } finally {
        await mongoose.disconnect();
        await db.stop();
    }
}, 30000);
