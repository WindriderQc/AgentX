'use strict';

const assignments = require('../../../data/ranking-levels-v1.json');

// Editorial difficulty is a view of the general catalog. Execution level
// stays in the saved prompt contract and never changes on this read path.
const RANKING_LEVEL_VERSION = 'editorial-v1';
const RANKING_LEVELS = Object.freeze(Object.keys(assignments).map(Number).sort((a, b) => a - b));
const byName = new Map();
for (const rank of RANKING_LEVELS) {
    for (const [category, level, name] of assignments[rank]) {
        byName.set(name, { category, level, rank });
    }
}

// Unknown or locally authored prompts stay visible as unclassified. Never
// guess a ten-level assignment from the original five-level scale.
function rankingLevelFor(prompt) {
    if (!prompt || prompt.custom) return null;
    const entry = byName.get(prompt.name);
    return entry && prompt.level === entry.level && prompt.category === entry.category
        ? entry.rank : null;
}

module.exports = { RANKING_LEVEL_VERSION, RANKING_LEVELS, rankingLevelFor };
