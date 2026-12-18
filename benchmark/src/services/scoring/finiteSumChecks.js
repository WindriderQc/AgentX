'use strict';

// The sum and the proposed product both come from the submitted working.
// A wrong final number alone must not cost a second time here.
const NATURAL = /^(?:0|[1-9]\d{0,11})$/;
const TIMES = /\\(?:times|cdot)(?![a-zA-Z])|[·⋅*]/g;
const DISPUTED = /\b(?:incorrect|wrong|mistake|error|instead|false|correction|faux|erreur|rectification)\b/i;

function consecutiveSum(rhs) {
    const terms = rhs.split('+').map(t => t.trim());
    const gap = terms.indexOf('…');
    // The direction and step must be visible. A lone pair of endpoints
    // doesn't distinguish the integers from an even or odd subsequence.
    if (gap < 2 || gap === terms.length - 1 ||
        !terms.every((term, i) => i === gap || NATURAL.test(term))) return null;
    const first = BigInt(terms[0]);
    const last = BigInt(terms[terms.length - 1]);
    const step = last > first ? 1n : -1n;
    for (let i = 1; i < terms.length; i++) {
        if (i === gap || i === gap + 1) continue;
        if (BigInt(terms[i]) - BigInt(terms[i - 1]) !== step) return null;
    }
    if ((BigInt(terms[gap + 1]) - BigInt(terms[gap - 1])) * step < 2n) return null;
    const count = (last - first) * step + 1n;
    return { first: first < last ? first : last, count, sum: count * (first + last) / 2n };
}

function equation(line) {
    // Whole expressions only. Never pick a suffix out of -2S, S₁, 1/2S,
    // S = x + 2 × 3, a decimal, or a modular claim.
    const intro = /^(?:to (?:find|calculate|compute)|let|soit|posons)\s+/i;
    const definition = intro.test(line);
    line = line.replace(intro, '').trim();
    const math = line.match(/^\$\$([^$]+)\$\$|^\$([^$]+)\$|^\\\((.+?)\\\)|^\\\[(.+?)\\\]/);
    if (math) {
        const suffix = line.slice(math[0].length).trim();
        if (suffix && !/^[.,;:]$/.test(suffix) && !(definition && /^(?:using|by|avec)\s/i.test(suffix))) return null;
        line = math[1] || math[2] || math[3] || math[4];
    }
    const normalized = line.trim().replace(/[.,;:]$/, '')
        .replace(/\\(?:[cl]?dots)(?![a-zA-Z])|\.{3}/g, '…')
        .replace(/\\(?:q?quad\b|[,;!])/g, ' ').replace(TIMES, '×').trim();
    const match = normalized.match(/^(?:([1-9]\d{0,11})\s*×?\s*)?([A-Za-z])\s*=\s*(.+)$/);
    if (!match) return null;
    const [, factor, variable, rhs] = match;
    if (!factor && rhs.includes('…') && !rhs.includes('(')) {
        return { variable, series: consecutiveSum(rhs) };
    }
    if (definition) return null;
    const [product, trailing, extra] = rhs.split('=');
    if (extra !== undefined || (trailing !== undefined &&
        !/^(?:\d{1,25}|\d{1,3}(?:,\d{3}){1,8}|\[masked\])$/.test(trailing.trim()))) return null;
    const parts = product.split('×').map(p => p.trim());
    if (parts.length !== 2 || !parts.every(p => NATURAL.test(p))) return null;
    return { variable, factor, parts };
}

function finiteSumChecks(work) {
    if (typeof work !== 'string' || work.length > 65536 || DISPUTED.test(work)) return [];
    const definitions = new Map();
    const products = new Map();
    for (const line of work.split(/\r?\n/)) {
        if (line.length > 1024 || !line.includes('=')) continue;
        const claim = equation(line.trim());
        if (!claim) continue;
        const { variable, series, factor, parts } = claim;
        const prior = definitions.get(variable);
        if (!parts) {
            // Forwards and backwards are equivalent. A changed range makes
            // the scope of this symbol ambiguous, even for earlier checks.
            const conflict = prior && (!series || prior.first !== series.first || prior.count !== series.count);
            definitions.set(variable, conflict || prior === null ? null : series);
        } else if (prior) {
            const expression = (factor || '') + variable + ' = ' + parts.join(' × ');
            const left = BigInt(factor || 1) * prior.sum;
            const right = BigInt(parts[0]) * BigInt(parts[1]);
            products.set(expression, { variable, check: { kind: 'finite-sum', expression,
                valid: left === right, left: String(left), right: String(right) } });
        }
    }
    return [...products.values()].filter(p => definitions.get(p.variable)).map(p => p.check);
}

module.exports = { finiteSumChecks };
