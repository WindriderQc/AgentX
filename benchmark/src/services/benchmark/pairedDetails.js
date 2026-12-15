'use strict';

// Only aggregates of the rows already admitted to the quality comparison.
// Never expose answers, hidden reasoning, prompts or judge transcripts.
function sideSummary(pairs, side) {
    let attempts = 0, repeated = 0, varied = 0, timed = 0, duration = 0;
    for (const pair of pairs) {
        const row = pair[side];
        attempts += row.count;
        if (row.count > 1) {
            repeated++;
            if (row.minScore < row.maxScore) varied++;
        }
        if (row.timed && Number.isFinite(row.duration)) {
            timed += row.timed;
            duration += row.duration;
        }
    }
    return {
        attempts, repeated, varied,
        meanMs: timed === attempts ? Math.round(duration / attempts) : null
    };
}

const rounded = value => Math.round(value * 100) / 100;

function pairedDetails(pairs, grade, gap, strata) {
    const summary = {
        candidate: sideSummary(pairs, 0),
        reference: sideSummary(pairs, 1),
        fixedPrompts: [...strata.values()].filter(cell => cell.length === 1).length,
        unequalCounts: pairs.filter(([a, b]) => a.count !== b.count).length
    };
    // Bound quadratic work on custom catalogs. The paired interval and
    // descriptive repeat/timing summaries remain available on larger sets.
    if (pairs.length > 512) return summary;
    const changes = [];
    let reversals = 0;
    for (const pair of pairs) {
        // Remove the entire question on both sides. The native score
        // includes coverage, confidence, offsets, clipping and rounding.
        const rest = pairs.filter(p => p !== pair);
        const without = rounded((grade(rest, 0) - grade(rest, 1)) / 10);
        if (without * gap < 0) reversals++;
        const [a, b] = pair;
        if (without !== gap) changes.push({
            name: String(a.name || b.name || 'Unnamed question').slice(0, 120),
            category: a.category, level: a.level,
            candidate: rounded(a.sum / a.count), reference: rounded(b.sum / b.count),
            without, impact: rounded(gap - without)
        });
    }
    changes.sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact));
    return { ...summary, reversals, questions: changes.slice(0, 5) };
}

module.exports = { pairedDetails };
