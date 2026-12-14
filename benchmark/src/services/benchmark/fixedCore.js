'use strict';

const { fingerprint } = require('../../../../shared/workerContract');

const ID = 'core-v1';
// Order is part of the contract. Bind to catalog identities, never installation IDs.
const NAMES = [
    'Alert Routing Decision', 'Basic Addition',
    'Leap Year Date Validation', 'Merge Frequency Maps',
    'Compute and Format Output', 'Rotate Rectangular Grid', 'Quoted Mail and Direct Lookup',
    'Approved Bulletin at Cutoff', 'Corrected Reminder Preference',
    'Parse Quoted CSV Record', 'Evaluate Integer RPN Stack', 'DFA as JSON Specification',
    'Compound Interest Growth', 'Scoped Attachment Permission', 'Earliest Shared Calendar Slot',
    'Reordered Delivery Receipts', 'Normalize Active Source Records', 'Minimum Transfer Top Up',
    'Arithmetic Expression Evaluator', 'Constrained Job Shop Schedule', 'Stable Topological Schedule',
    'Constrained Optimization', 'Dispatch Before Paired Deadlines', 'Source Bound Delegated Delivery'
];
// Hash of the ordered resume manifest without database IDs, including levels,
// categories, reference tests, grading rules and expected results. Publish a new
// suite ID when deliberately revising a member, even if its name is unchanged.
const DIGEST = 'ee5d7a6fb3ec76475690e9286bd58b5b7ecf76367323675a362910348a01a71b';

function fixedCore(prompts) {
    function unavailable(error) {
        return { id: ID, available: false, error };
    }
    const members = [];
    for (const name of NAMES) {
        const matches = prompts.filter(p => !p.custom && p.name === name);
        if (matches.length !== 1 || !matches[0]._id) {
            return unavailable('Fixed core v1 requires exactly one library prompt named ' + name);
        }
        members.push(matches[0]);
    }
    const manifest = require('./batchResumeEvidence').promptManifest(members);
    const digest = fingerprint(manifest.map(p => p.fingerprint));
    if (digest !== DIGEST) return unavailable('Fixed core v1 has changed. Check the prompt library and scoring rules.');
    return {
        id: ID, available: true, count: members.length,
        levels: [...new Set(members.map(p => p.level))],
        prompt_ids: manifest.map(p => p.id)
    };
}

function fail(message, statusCode) {
    throw Object.assign(new Error(message), { code: 'BENCHMARK_PROMPT_SUITE', statusCode });
}

// Validate before preflight and again against the actual documents after seed.
// A stale client must never silently run a different or sampled question set.
async function validatePromptSuite({ prompt_suite, prompt_ids, levels, depth_config }, prompts) {
    if (prompt_suite == null) return;
    if (prompt_suite !== ID || depth_config != null || !Array.isArray(prompt_ids) || !Array.isArray(levels)) {
        fail('Fixed core v1 requires explicit prompt_ids and levels, without a depth preset.', 400);
    }
    const catalog = prompts || await require('../../../models/BenchmarkPrompt').find({ name: { $in: NAMES } });
    const suite = fixedCore(catalog);
    if (!suite.available) fail(suite.error, 409);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (!same(suite.prompt_ids, prompt_ids) || !same(suite.levels, levels)) {
        fail('The selection does not match Fixed core v1. Refresh the catalog.', 409);
    }
}

module.exports = { fixedCore, validatePromptSuite };
