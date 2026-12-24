'use strict';

const { createHash } = require('node:crypto');

// Select controls from the catalog alone, including successful questions.
// Every configuration uses the same draw for the same catalog. Never replace
// an already repeated control with a question chosen from its outcomes.
function controls(catalog) {
    const groups = new Map();
    for (const [key, { category }] of catalog) {
        if (!groups.has(category)) groups.set(category, []);
        const hash = createHash('sha256').update('ranking-stability-v1:' + key).digest('hex');
        groups.get(category).push({ key, hash });
    }
    return [...groups.keys()].sort().flatMap(category =>
        groups.get(category).sort((a, b) => a.hash.localeCompare(b.hash)).slice(0, 2));
}

// Input is one model, host and quality cohort, grouped by current question.
// Repeating the same seed can reveal grade variation, but does not add a seed.
// The panel is a read-only estimate. It does not change any ranking weights.
function rankingStability(questions, catalog) {
    if (!catalog?.size || questions?.size !== catalog.size) return null;
    let repeated = 0, varied = 0;
    for (const [key, { count, minScore, maxScore }] of questions) {
        if (!catalog.has(key) || !(count >= 1)) return null;
        if (count > 1) {
            repeated++;
            if (minScore < maxScore) varied++;
        }
    }

    let additional = 0, unknown = 0, estimatedMs = 0;
    const panel = controls(catalog).map(({ key }) => {
        const { category, name } = catalog.get(key);
        const row = questions.get(key);
        const seeds = new Set((row.seeds || []).filter(s => Number.isSafeInteger(s) && s >= 0)).size;
        const needed = seeds ? Math.max(0, 3 - seeds) : null;
        if (needed === null) unknown++;
        if (needed > 0) {
            additional += needed;
            if (row.timed !== row.count || !Number.isFinite(row.duration) || row.duration <= 0) estimatedMs = null;
            else if (estimatedMs !== null) estimatedMs += row.duration / row.count * needed;
        }
        return { name, category, seeds, additional: needed };
    });
    return {
        repeated, varied,
        panel: { questions: panel, additional, unknown, estimatedMs: estimatedMs === null ? null : Math.round(estimatedMs) }
    };
}

module.exports = { rankingStability };
