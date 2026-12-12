'use strict';

function visibleTargets(query) {
    return {
        includeUnavailableModels: ['1', 'true', 'yes', 'on'].includes(String(query.includeUnavailableModels || '').toLowerCase()),
        includeCloud: String(query.includeCloud ?? 'true').toLowerCase() !== 'false'
    };
}

function generalistLeaderboardOptions(query) {
    const axis = String(query.axis || 'composite').toLowerCase();
    const hostScope = String(query.hostScope || 'all').toLowerCase();
    const challengeScope = String(query.challengeScope || 'all').toLowerCase();
    return {
        axis: ['composite', 'quality', 'deterministic', 'subjective'].includes(axis) ? axis : 'composite',
        hostScope: ['primary', 'current'].includes(hostScope) ? hostScope : 'all',
        challengeScope: ['advanced', 'foundation'].includes(challengeScope) ? challengeScope : 'all',
        residency: ['cpu', 'gpu'].includes(String(query.residency)) ? String(query.residency) : null,
        ...visibleTargets(query),
        ...(query.series === 'all' && query.includeUnavailableModels === undefined ? { includeUnavailableModels: true } : {}),
        ...(query.series === 'all' ? { series: 'all' } : {})
    };
}

module.exports = { generalistLeaderboardOptions, visibleTargets };
