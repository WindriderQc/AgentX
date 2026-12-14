'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { QUALIFICATION_PROMPT_NAMES, isQualificationPrompt } = require('../../../../shared/benchmarkQualification');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');

// Versioned contracts are independent of installation-specific Mongo IDs.
// The ordering, reference tests, expected output and grading rules are frozen
// together. Publish a new ID when any part of a suite changes.
const suites = [
    {
        id: 'ranking-v1',
        names: [
            'Exact JSON Array Output',
            'Leap Year Date Validation', 'Gauss Derivation Check', 'Past Conditional Phone Call',
            'Household Mail Triage', 'Merge Closed Intervals', 'CAP Theorem in Practice',
            'Goal-Aligned Project Dialogue',
            'Deadlock Diagnosis', 'Logical Fallacy Analysis', 'Binomial Probability',
            'Consensus Protocol Intuition', 'Acrostic With Constraints', 'Collaborative Design Conversation',
            'Cultural Reference Rain Check', 'Diagnose Versioned Artifact Drift',
            'Build Order With Cycle Detection', 'Eight Seats In A Row Two', 'Digit Sum Of A Factorial',
            'Isolation Levels and Write Skew', 'Ranking With Adjustments And Tie Breaks',
            'Reverse Chronology Ring Story', 'Flamenco Duende Translation', 'Redaction Test Cases'
        ],
        digest: '9c5b8cf19ed02317c923927a2244dad25a9e55bf84e047a50d8747e11fbfecaa'
    },
    {
        id: 'nestor-v1',
        names: QUALIFICATION_PROMPT_NAMES,
        digest: 'ac84917d72036c4874c4fdcabb51b1bf768178b405bc4a25e1701addd9bdd435'
    }
];

function resolveSuite({ id, names, digest }, prompts) {
    const members = [];
    for (const name of names) {
        const matches = prompts.filter(p => !p.custom && p.name === name);
        if (matches.length !== 1 || !matches[0]._id) {
            return { id, available: false, error: id + ' requires exactly one library prompt named ' + name };
        }
        members.push(matches[0]);
    }
    const manifest = require('./batchResumeEvidence').promptManifest(members);
    if (fingerprint(manifest.map(p => p.fingerprint)) !== digest) {
        return { id, available: false, error: id + ' has changed. Check the prompt library and scoring rules.' };
    }
    return {
        id, available: true, count: members.length,
        levels: [...new Set(members.map(p => p.level))].sort((a, b) => a - b),
        prompt_ids: manifest.map(p => p.id)
    };
}

function promptSuites(prompts) {
    return suites.map(spec => resolveSuite(spec, prompts));
}

function fail(message, statusCode) {
    throw Object.assign(new Error(message), { code: 'BENCHMARK_PROMPT_SUITE', statusCode });
}

// Validate before preflight and again after library sync on the actual documents.
async function validatePromptSuite({ prompt_suite, prompt_ids, levels, depth_config }, prompts) {
    if (prompt_suite == null) {
        // Also catch a saved explicit selection without a suite tag. A targeted
        // rerun of only qualification or only general prompts remains valid.
        if (!Array.isArray(prompt_ids) || prompt_ids.length < 2) return;
        if (!prompts && prompt_ids.some(id => !/^[a-f0-9]{24}$/i.test(String(id)))) {
            fail('Invalid prompt ID in the requested selection.', 400);
        }
        const picked = prompts || await BenchmarkPrompt.find({ _id: { $in: prompt_ids } }, 'name');
        if (picked.some(isQualificationPrompt) && picked.some(p => !isQualificationPrompt(p))) {
            fail('Run Nestor qualification separately from general benchmark prompts.', 400);
        }
        return;
    }
    const spec = suites.find(s => s.id === prompt_suite);
    if (!spec) fail('Unknown or retired prompt suite. Choose a current suite.', 400);
    if (depth_config != null || !Array.isArray(prompt_ids) || !Array.isArray(levels)) {
        fail('A fixed suite requires explicit prompt_ids and levels, without a depth preset.', 400);
    }
    const catalog = prompts || await BenchmarkPrompt.find({ name: { $in: spec.names } });
    const suite = resolveSuite(spec, catalog);
    if (!suite.available) fail(suite.error, 409);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (!same(suite.prompt_ids, prompt_ids) || !same(suite.levels, levels)) {
        fail('The selection does not match ' + spec.id + '. Refresh the catalog.', 409);
    }
}

module.exports = { promptSuites, validatePromptSuite };
