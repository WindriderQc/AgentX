'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const {
    QUALIFICATION_PROMPT_NAMES, isQualificationPrompt, CHALLENGE_PROMPT_NAMES, isChallengePrompt
} = require('../../../../shared/benchmarkQualification');
const BenchmarkPrompt = require('../../../models/BenchmarkPrompt');

// Versioned contracts are independent of installation-specific Mongo IDs.
// The ordering, reference tests, expected output and grading rules are frozen
// together. Publish a new ID when any part of a suite changes.
const suites = [
    {
        id: 'ranking-v2',
        names: [
            'Redis Race Condition', 'Deadlock Diagnosis',
            'Arithmetic Expression Evaluator', 'Simple Syllogism',
            'Logical Fallacy Analysis', 'Eight Seats In A Row Two',
            'Committee Combinations', 'Binomial Probability',
            'Strings Avoiding Two Patterns', 'Largest Planet Recall',
            'Consensus Protocol Intuition', 'Isolation Levels and Write Skew',
            'Constrained Word Bullet List', 'Acrostic With Constraints',
            'Ring Automaton Five Steps', '40-Hour Day World Building',
            'Noir Detective Story Opening', 'Lipogram Storm Scene',
            'Past Conditional Phone Call', 'Verlaine Poetic Line',
            'Flamenco Duende Translation', 'Apply File Scope Rule',
            'Profiler Failure Diagnosis', 'Redaction Test Cases',
            'Parts Inventory Pipeline', 'Extract Shared Helper',
            'Four Knights and Knaves', 'Goal-Aligned Project Dialogue',
            'Cultural Reference Rain Check', 'Respect Tool Preconditions',
            'Clamp Integer Boundaries', 'Gauss Derivation Check',
            'Eight Islanders One', 'Structured JSON Object',
            'TLS 1.3 Handshake', 'Tool Selection As JSON',
            'First Unique Character', 'AI Consciousness Story Plot',
            'Prescription Request to English', 'Sparse Matrix Vector Product',
            'Household Mail Triage', 'Ranking With Adjustments And Tie Breaks',
            'Last Three Digits of a Power', 'Count Words Function',
            'Operations Runbook Recall', 'Eight Balls Balance Problem',
            'Preserve Unknown Execution', 'Trace Three Value State Machine',
            'Time as River Metaphor', 'French Coffee Order',
            'Two-Sentence Rain Constraint', 'Remainder Of A Large Power',
            'Interval Merge With Invalids', 'Identify Failed Dependency',
            'Trace Loop Else And Slices', 'River Crossing Story Recall',
            'Stack Machine Trace', 'Build Order With Cycle Detection',
            'Operations Doc Review', 'Leap Year Date Validation',
            'Collaborative Design Conversation', 'Legal Exception Clause',
            'Basic Addition', 'Trace Aliased Nested Lists'
        ],
        digest: 'c274aa9da7880bc4e46f944dfdf9f1a102d276e5e2f0ec8fa6a4a460c3525784'
    },
    {
        id: 'nestor-v1',
        names: QUALIFICATION_PROMPT_NAMES,
        digest: 'ac84917d72036c4874c4fdcabb51b1bf768178b405bc4a25e1701addd9bdd435'
    },
    {
        id: 'challenge-v1',
        names: CHALLENGE_PROMPT_NAMES,
        digest: '04af195ea2231529c10420ade47e93ef37efdf4124b2e42cf284148e0ec3789e'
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
        // rerun within one catalog remains valid.
        if (!Array.isArray(prompt_ids) || prompt_ids.length < 2) return;
        if (!prompts && prompt_ids.some(id => !/^[a-f0-9]{24}$/i.test(String(id)))) {
            fail('Invalid prompt ID in the requested selection.', 400);
        }
        const picked = prompts || await BenchmarkPrompt.find({ _id: { $in: prompt_ids } }, 'name');
        if (picked.some(isChallengePrompt) && picked.some(p => !isChallengePrompt(p))) {
            fail('Run the challenge separately from general and qualification prompts.', 400);
        }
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
