'use strict';

const ranking = require('./currentGrades');
const { GENERALIST_AGGREGATION_OPTIONS } = require('./generalistScoreConstants');
const { attemptScope, entryGroupId, entryKey } = require('./leaderboardPerformance');
const { budgetFailureExpression } = require('./leaderboardBudget');
const { subscriptionSources } = require('../../../../shared/executionEvidence');

// The harness runner stores both the requested setting and the broker's
// normalized, public receipt. Bind the observation to this exact catalog entry
// before grouping so a different attempt cannot supply the missing proof.
function verifiedSubscriptionReasoning() {
    const proof = '$execution_receipt.execution';
    return { $and: [
        { $eq: ['$execution_target.mode', 'isolated_model'] },
        { $or: subscriptionSources.map(({ source, adapter, api }) => ({ $and: [
            { $eq: ['$execution_target.adapter.name', adapter] },
            { $eq: ['$execution_target.api.name', api] },
            { $eq: [`${proof}.source`, source] },
            // Older projections may omit the harness identity.
            { $eq: [{ $ifNull: ['$execution_target.harness.name', 'openclaw'] }, source] },
            { $eq: [{ $ifNull: ['$execution_receipt.identity.harness.name', 'openclaw'] }, source] }
        ] })) },
        { $eq: ['$execution_target.tier', 'free_cloud'] },
        { $eq: ['$execution_target.billing', 'included'] },
        { $eq: ['$execution_settings.sampling_profile', 'production'] },
        { $eq: ['$execution_receipt.executionProfile', 'portable'] },
        { $eq: ['$execution_receipt.finalState', 'succeeded'] },
        { $eq: ['$execution_receipt.result.contractSatisfied', true] },
        { $eq: ['$execution_receipt.identity.adapter.name', '$execution_target.adapter.name'] },
        { $eq: [{ $type: `${proof}.targetFingerprint` }, 'string'] },
        { $eq: [`${proof}.targetFingerprint`, '$execution_target.catalogFingerprint'] },
        { $eq: [`${proof}.reasoningEffort`, 'low'] },
        { $eq: [`${proof}.outputLimitMode`, 'verified-usage'] },
        { $isNumber: `${proof}.providerMaxOutputTokens` },
        { $isNumber: '$execution_settings.num_predict' },
        { $isNumber: '$execution_receipt.usage.outputTokens' },
        { $gt: ['$execution_receipt.usage.outputTokens', 0] },
        { $lte: ['$execution_receipt.usage.outputTokens', '$execution_settings.num_predict'] },
        { $lte: ['$execution_settings.num_predict', `${proof}.providerMaxOutputTokens`] }
    ] };
}

// Use the resolved request setting. The presence of a hidden trace is not
// proof of which setting was requested. 'native' never sent a think option
// even though its result record can carry the Boolean schema default.
function classifyReasoning(settings) {
    const modes = new Set(settings.map(({ mode, think, harness, subscription }) => {
        if (harness) return subscription && think === true && ['on', 'explicit_thinking'].includes(mode) ? 'on' : 'unknown';
        if (typeof think !== 'boolean') return 'unknown';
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
    const rows = await ranking.aggregate([
        { $match: match },
        { $group: {
            // Historical answers can share a cohort and host with a current
            // answer. Neither side can supply the other side's request mode.
            _id: { ...entryGroupId(true), stalePrompt },
            settings: { $addToSet: {
                mode: '$execution_settings.think_mode',
                think: '$execution_settings.think',
                harness: { $eq: ['$execution_target.executionKind', 'harness'] },
                subscription: { $cond: [
                    { $eq: ['$execution_target.executionKind', 'harness'] },
                    verifiedSubscriptionReasoning(), false
                ] },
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
