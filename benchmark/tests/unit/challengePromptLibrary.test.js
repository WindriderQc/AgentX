'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { build } = require('../../scripts/hard-prompts/challenge.cjs');
const { CHALLENGE_PROMPT_NAMES, isGeneralPrompt, isQualificationPrompt, isChallengePrompt } = require('../../../shared/benchmarkQualification');
const library = require('../../data/benchmark-prompts-challenge.json');
const ordinary = [...require('../../data/benchmark-prompts.json'), ...require('../../data/benchmark-prompts-hard.json')];
const qualification = require('../../data/benchmark-prompts-focused.json');
const BenchmarkPrompt = require('../../models/BenchmarkPrompt');
const { scoreResponse } = require('../../src/services/qualityScorer');

test('all twelve keys match the exhaustive solvers and traces and belong only to the challenge', () => {
    expect(build()).toEqual(library);
    expect(library).toHaveLength(12);
    expect(library.map(p => p.name)).toEqual(CHALLENGE_PROMPT_NAMES);
    expect(new Set(CHALLENGE_PROMPT_NAMES).size).toBe(12);
    for (const p of library) {
        expect(isGeneralPrompt(p)).toBe(false);
        expect(isQualificationPrompt(p)).toBe(false);
        expect(isChallengePrompt({ prompt_name: p.name })).toBe(true);
    }
    expect(ordinary.every(isGeneralPrompt)).toBe(true);
    expect(qualification.some(isChallengePrompt)).toBe(false);
});

test.each(library)('$name accepts the key and rejects a structurally valid wrong result without a judge', async entry => {
    const doc = new BenchmarkPrompt(entry);
    await doc.validate();
    const prompt = doc.toObject();
    const score = response => scoreResponse({ prompt, response, skipLLM: true });
    const parsed = JSON.parse(entry.expected_answer);
    const reordered = Object.fromEntries(Object.entries(parsed).reverse());
    const correct = await score(JSON.stringify(reordered, null, 2));
    expect(correct).toMatchObject({
        scoring_method: 'deterministic', deterministic_pass: true, quality_score: 10, format_compliant: true
    });
    const key = Object.keys(parsed)[0];
    if (Array.isArray(parsed[key])) parsed[key][0]++;
    else if (typeof parsed[key] === 'number') parsed[key]++;
    else if (typeof parsed[key] === 'string') parsed[key] = [...parsed[key]].reverse().join('');
    else parsed[key].A++;
    const wrong = await score(JSON.stringify(parsed));
    expect(wrong).toMatchObject({
        scoring_method: 'deterministic', deterministic_pass: false, format_compliant: true, subjective_score: null
    });
    expect(wrong.quality_score).toBeLessThanOrEqual(2);
    expect(await score('unreadable')).toMatchObject({ scoring_method: 'deterministic', format_compliant: false });
});
