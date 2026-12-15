'use strict';

const BenchmarkResult = require('../../../models/BenchmarkResult');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { attemptScope, entryGroupId, entryKey } = require('./leaderboardPerformance');
const { budgetFailureExpression } = require('./leaderboardBudget');

// Use the resolved request setting. The presence of a hidden trace is not
// proof of which setting was requested. 'native' never sent a think option
// even though its result record can carry the Boolean schema default.
function classifyReasoning(settings) {
    const modes = new Set(settings.map(({ mode, think, harness }) => {
        if (harness || typeof think !== 'boolean') return 'unknown';
        // The direct executor also persists literal on/off as fallback modes.
        if (mode === 'final_only' || mode === 'off') return think ? 'unknown' : 'off';
        if (mode === 'explicit_thinking' || mode === 'on') return think ? 'on' : 'unknown';
        // Older rows can carry a positive flag without a named mode. False
        // alone is indistinguishable from BenchmarkResult's schema default.
        if (mode == null) return think ? 'on' : 'unknown';
        if (!['best_qualified', 'profile_auto'].includes(mode)) return 'unknown';
        return think ? 'on' : 'off';
    }));
    if (modes.has('on') && modes.has('off')) return 'mixed';
    return modes.size === 1 ? [...modes][0] : 'unknown';
}

async function reasoningByEntry(base, stalePrompt) {
    // Derive one mode per model, host and series across the current catalog.
    // A level or score-axis filter must not promote a mixed run to pure
    // reasoning just because only its harder questions are now visible.
    const match = attemptScope(base);
    delete match.prompt_level;
    const rows = await BenchmarkResult.aggregate([
        { $match: match },
        { $group: {
            // Historical answers can share a cohort and host with a current
            // answer. Neither side can supply the other side's request mode.
            _id: { ...entryGroupId(true), stalePrompt },
            settings: { $addToSet: {
                mode: '$execution_settings.think_mode',
                think: '$execution_settings.think',
                harness: { $eq: ['$execution_target.executionKind', 'harness'] },
                // A charged failure is evidence of the mode used, including
                // when all successful answers in an adaptive series were off.
                measured: { $or: [budgetFailureExpression(), { $and: [
                    { $eq: ['$success', true] },
                    { $ne: ['$infra_error', true] },
                    { $ne: ['$excluded_from_leaderboard', true] }
                ] }] }
            } }
        } }
    ], GENERALIST_AGGREGATION_OPTIONS);
    const modes = { current: new Map(), historical: new Map() };
    for (const { _id, settings } of rows) {
        // A failure before inference may have no settings. Do not let such a
        // failure obscure the mode of a successful retry.
        const measured = settings.filter(sample => sample.measured);
        const entries = _id.stalePrompt ? modes.historical : modes.current;
        entries.set(entryKey(_id.model, _id.host, _id.cohort),
            classifyReasoning(measured.length ? measured : settings));
    }
    return modes;
}

module.exports = { reasoningByEntry };
