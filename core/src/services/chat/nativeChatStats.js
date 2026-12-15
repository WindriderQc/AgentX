'use strict';

const { promptCacheVerdict } = require('../routing/promptCacheAttribution');

function nativeChatStats(stats, { promptEvalDuration, firstTokenMs, phases, promptCache, numCtx }) {
    const performance = {};
    if (Number.isFinite(promptEvalDuration) && promptEvalDuration >= 0) {
        performance.promptEvalDuration = promptEvalDuration;
    }
    if (Number.isFinite(firstTokenMs) && firstTokenMs >= 0) {
        performance.firstTokenMs = firstTokenMs;
    }
    const cache = promptCacheVerdict(promptCache, phases);
    if (cache) performance.promptCacheVerdict = cache.verdict;

    const hasPerformance = Object.keys(performance).length > 0;
    const hasContext = Number.isSafeInteger(numCtx) && numCtx > 0;
    if (!hasPerformance && !hasContext) return stats;
    return {
        ...stats,
        ...(hasPerformance && { performance: { ...stats?.performance, ...performance } }),
        ...(hasContext && { meta: { ...stats?.meta, numCtx } })
    };
}

module.exports = { nativeChatStats };
