'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const library = require('../../data/benchmark-prompts-focused.json');
const baseline = require('../../data/benchmark-prompts.json');
const hard = require('../../data/benchmark-prompts-hard.json');
const BenchmarkPrompt = require('../../models/BenchmarkPrompt');
const { scoreResponse } = require('../../src/services/qualityScorer');

function earliestSharedSlot() {
    // Minutes from 09:00 at the office. The second calendar's clock is ahead.
    const blocked = [[20, 45], [100, 115], ...[[30, 45], [80, 95], [160, 180]].map(([a, b]) => [a - 30, b - 30])];
    const clock = minutes => `${String(9 + Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    for (let t = 0; t + 35 <= 150; t++) {
        if (blocked.every(([start, end]) => t + 35 <= start || t >= end)) {
            return { fin: clock(t + 35), debut: clock(t) };
        }
    }
    throw new Error('The example needs at least one feasible slot');
}

function optimumDispatch() {
    // Enumerate all feasible prefixes, including plans that skip a task.
    const tasks = [
        ['A', 20, 45, 6], ['B', 15, 40, 5], ['C', 25, 65, 9, 'A'],
        ['D', 15, 50, 6], ['E', 20, 60, 8, 'B'], ['F', 10, 35, 3]
    ];
    let best = { ordre: '', points: 0 };
    function explore(order, minute, points) {
        if (points > best.points || (points === best.points && order < best.ordre)) best = { ordre: order, points };
        for (const [id, duration, deadline, gain, need] of tasks) {
            const end = minute + duration;
            if (!order.includes(id) && (!need || order.includes(need)) && end <= Math.min(65, deadline)) {
                explore(order + id, end, points + gain);
            }
        }
    }
    explore('', 0, 0);
    return best;
}

// The witnesses solve the stated examples independently of their stored keys.
// Every counterexample has the requested structure and changes the decision.
const cases = [
    ['Quoted Mail and Direct Lookup', { B: 'LIRE', A: 'REPONDRE' }, { A: 'LIRE', B: 'LIRE' }],
    ['Approved Bulletin at Cutoff', { quai: 5, bulletin: 'Q12' }, { quai: 6, bulletin: 'Q15' }],
    ['Corrected Reminder Preference', { '16': ['19:00', 'texto'], '09': ['17:00', 'courriel'] },
        { '16': ['17:00', 'courriel'], '09': ['17:00', 'courriel'] }],
    ['Scoped Attachment Permission', { publier: [], brouillon: ['P'] }, { brouillon: ['P'], publier: ['Q'] }],
    ['Earliest Shared Calendar Slot', earliestSharedSlot(), { debut: '09:45', fin: '10:20' }],
    ['Reordered Delivery Receipts', { inconnus: ['K8'], refuses: ['K2'], livres: ['K4'] },
        { inconnus: ['K8'], refuses: ['K2'], livres: ['K4', 'K4'] }],
    ['Normalize Active Source Records', { P2: 0.45 * 1000, M7: 1.05 * 1000 }, { P2: 450, M7: 3000 }],
    ['Minimum Transfer Top Up', Math.ceil((145 - (92 - 18 + 24 - 17)) / 12), 5],
    ['Dispatch Before Paired Deadlines', optimumDispatch(), { ordre: 'DFBE', points: 22 }],
    ['Source Bound Delegated Delivery', { Q: 58, P: null }, { P: 46, Q: 58 }]
];

describe('focused prompt library', () => {
    test('adds distinct identities at intermediate and hard levels', () => {
        const all = [...baseline, ...hard, ...library];
        const identities = all.map(p => JSON.stringify([p.category, p.name.toLowerCase(), p.level]));
        expect(new Set(identities).size).toBe(all.length);
        expect(library.map(p => p.name).sort()).toEqual(cases.map(([name]) => name).sort());
        expect(library.map(p => p.level).sort()).toEqual([3, 3, 3, 4, 4, 4, 4, 4, 5, 5]);
    });

    test.each(cases)('%s scores correct and plausible incorrect answers without a judge', async (name, witness, wrong) => {
        const document = new BenchmarkPrompt(library.find(prompt => prompt.name === name));
        await document.validate();
        const prompt = document.toObject();
        expect(prompt.evaluation_authority).toBe('deterministic');
        expect(prompt.deterministic_scoring.strict).toBe(true);
        const score = answer => scoreResponse({ prompt, response: answer, skipLLM: true });

        const pass = await score(JSON.stringify(witness));
        expect(pass).toMatchObject({
            quality_score: 10, deterministic_pass: true, format_compliant: true, subjective_score: null, scoring_method: 'deterministic'
        });
        const fail = await score(JSON.stringify(wrong));
        expect(fail).toMatchObject({
            deterministic_pass: false, format_compliant: true, subjective_score: null, scoring_method: 'deterministic'
        });
        expect(fail.quality_score).toBeLessThanOrEqual(2);
        const malformed = await score('entrée invalide');
        expect(malformed.format_compliant).toBe(false);
        expect(malformed.scoring_method).toBe('deterministic');
    });
});

describe('targeted answers in the existing library', () => {
    test.each([
        ['Compounding Discount', 'The total is $100 - 25 = 75.\n\n75'],
        ['Compound Interest Growth', 'P = 1000.\nA \\approx 1160.75\n\n1160.75']
    ])('%s separates numeric correctness from the number-only format', async (name, response) => {
        const prompt = new BenchmarkPrompt(baseline.find(p => p.name === name)).toObject();
        expect(await scoreResponse({ prompt, response, skipLLM: true })).toMatchObject({
            deterministic_pass: true, quality_score: 10, scoring_method: 'deterministic',
            format_compliant: false, format_score: 4
        });
    });

    test.each([
        ['Linear Equation', '6', '17'],
        ['Compounding Discount', '75', '100'],
        ['Compound Interest Growth', (1000 * (1 + 0.05 / 4) ** 12).toFixed(2), '1160.76'],
        ['Constrained Optimization', '{"area_m2":5000,"length_m":100,"width_m":50}',
            '{"area_m2":2500,"length_m":100,"width_m":50}']
    ])('%s makes its expected quantity machine-checkable', async (name, correct, wrong) => {
        const prompt = new BenchmarkPrompt(baseline.find(p => p.name === name)).toObject();
        const grade = response => scoreResponse({ prompt, response, skipLLM: true });
        expect(await grade(correct)).toMatchObject({ deterministic_pass: true, quality_score: 10, format_compliant: true });
        expect(await grade(wrong)).toMatchObject({ deterministic_pass: false, scoring_method: 'deterministic' });
        if (name === 'Compounding Discount') expect(prompt.prompt).not.toContain('75');
    });

    test('the DFA contract spells out the nested representation and state labels', () => {
        const dfa = baseline.find(p => p.name === 'DFA as JSON Specification');
        expect(dfa.prompt).toContain('transitions (object with keys S0,S1,S2 in that order)');
        expect(dfa.prompt).toContain('keys "0" then "1"');
        expect(dfa.prompt).toContain('remainder');
        const { transitions } = JSON.parse(dfa.expected_answer);
        for (const state of [0, 1, 2]) for (const bit of [0, 1]) {
            expect(transitions['S' + state][bit]).toBe('S' + (state * 2 + bit) % 3);
        }
    });
});

test('the long journal requires joining distant events and ignoring superseded receipts', () => {
    const task = library.find(p => p.name === 'Source Bound Delegated Delivery');
    const lines = task.prompt.split('\n').slice(1, -1);
    expect(lines.length).toBeGreaterThan(200);
    const children = new Map(), receipts = new Map(), returns = new Map();
    for (const event of lines) {
        const parts = event.split(' ');
        if (parts[1] === 'désigne') children.set(parts[0], parts[2]);
        else if (parts[0] === 'source') receipts.set(parts[1], { child: parts[3], value: Number(parts[5]) });
        else if (parts[1] === 'vers') returns.set(parts[2] + '/' + parts[0], parts[4]);
        else throw new Error('Unexpected journal event');
    }
    function read(parent) {
        const child = children.get(parent);
        const receipt = receipts.get(returns.get(parent + '/' + child));
        return receipt?.child === child ? receipt.value : null;
    }
    expect({ P: read('P'), Q: read('Q') }).toEqual(JSON.parse(task.expected_answer));
});
