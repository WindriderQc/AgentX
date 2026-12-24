'use strict';

const { rankingStability } = require('../../../src/services/benchmark/rankingStability');

function fixture(categories = 1, size = 2) {
    const catalog = new Map(), questions = new Map();
    for (let i = 0; i < categories * size; i++) {
        const key = String(i);
        catalog.set(key, { category: 'domain-' + (i % categories), name: 'question-' + i, prompt: 'private' });
        questions.set(key, { count: 1, minScore: 10, maxScore: 10, seeds: [0], timed: 1, duration: 100, response: 'private' });
    }
    return { questions, catalog };
}

test('controls are drawn from the catalog independently of grades, timing, insertion order and model', () => {
    const { questions, catalog } = fixture(8, 20);
    const first = rankingStability(questions, catalog);
    expect(first).toMatchObject({ repeated: 0, varied: 0, panel: { additional: 32, unknown: 0, estimatedMs: 3200 } });
    expect(first.panel.questions).toHaveLength(16);
    for (let i = 0; i < 8; i++) {
        expect(first.panel.questions.filter(q => q.category === 'domain-' + i)).toHaveLength(2);
    }
    for (const q of questions.values()) Object.assign(q, { minScore: 0, maxScore: 0, duration: 200, seeds: [7] });
    const second = rankingStability(new Map([...questions].reverse()), new Map([...catalog].reverse()));
    expect(second.panel.questions).toEqual(first.panel.questions);
    expect(second.panel.estimatedMs).toBe(6400);
    expect(JSON.stringify(first)).not.toContain('private');
});

test('same-seed variation and distinct-seed coverage are separate, including budget zeroes', () => {
    const { questions, catalog } = fixture(2);
    const set = (key, patch) => Object.assign(questions.get(key), patch);
    set('0', { count: 3, timed: 3, duration: 300, minScore: 0, seeds: [0, 0, 0] });
    set('1', { count: 3, timed: 0, duration: 0, seeds: [1, 2, 3] });
    set('2', { count: 2, timed: 2, duration: 321, seeds: [0, 1] });
    set('3', { count: 4, timed: 1, duration: 222, seeds: [3, 2, 1, 0] });
    const before = structuredClone(questions);
    const { repeated, varied, panel } = rankingStability(questions, catalog);
    expect(questions).toEqual(before);
    expect({ repeated, varied }).toEqual({ repeated: 4, varied: 1 });
    expect(panel).toMatchObject({ additional: 3, estimatedMs: 361, unknown: 0 });
    expect(panel.questions).toEqual(expect.arrayContaining([
        { name: 'question-0', category: 'domain-0', seeds: 1, additional: 2 },
        { name: 'question-1', category: 'domain-1', seeds: 3, additional: 0 },
        { name: 'question-2', category: 'domain-0', seeds: 2, additional: 1 },
        { name: 'question-3', category: 'domain-1', seeds: 4, additional: 0 }
    ]));
});

test('unknown seeds require review and partial timing cannot estimate remaining generation time', () => {
    const { questions, catalog } = fixture(3, 1);
    questions.get('0').seeds = null;
    questions.get('1').seeds = [null, -1, 2.5, '7'];
    Object.assign(questions.get('2'), { count: 2, timed: 1, seeds: [null, 4] });
    const { panel } = rankingStability(questions, catalog);
    expect(panel).toMatchObject({ additional: 2, unknown: 2, estimatedMs: null });
    expect(panel.questions.map(q => q.additional)).toEqual([null, null, 2]);
});

test('incomplete, stale and empty manifests have no stability plan', () => {
    const { questions, catalog } = fixture();
    expect(rankingStability(new Map(), new Map())).toBeNull();
    questions.delete('0');
    expect(rankingStability(questions, catalog)).toBeNull();
    questions.set('stale', questions.get('1'));
    expect(rankingStability(questions, catalog)).toBeNull();
});
