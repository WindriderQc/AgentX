'use strict';

const { finiteSumChecks } = require('./finiteSumChecks');

// These are falsification checks, not a proof of correctness. Only compare
// complete expressions in a small integer grammar, never a numeric substring
// of an unknown formula. Bounds also apply to model-authored input.
const MAX_BITS = 8192;
const MAX_CHECKS = 128;
const MAX_WORK = 16384;
const DISPUTED = /\b(?:wrong|incorrect|invalid|false|mistake|error|counterexample|suppose|if|assume|not|rather than|instead|correction|faux|erreur|rectifi\w*|supposons|si)\b|[?≠]|\\(?:ne|neq|cancel|not)\b|~~/i;

function integer(text) {
    if (!text || text.length > 160 || !/^[0-9()+*/^\s-]+$/.test(text)) return null;
    const tokens = text.match(/\d+|[^\s]/g);
    if (!tokens || tokens.length > 64) return null;
    let pos = 0;
    function accept(t) {
        if (tokens[pos] !== t) return false;
        pos++;
        return true;
    }
    function power() {
        const negative = accept('-');
        let n;
        if (accept('(')) {
            n = sum();
            if (n === null || !accept(')')) return null;
        } else {
            const digits = tokens[pos++];
            if (!digits || !/^(?:0|[1-9]\d{0,39})$/.test(digits)) return null;
            n = BigInt(digits);
        }
        if (accept('^')) {
            const exp = tokens[pos++];
            if (!exp || !/^(?:0|[1-9]\d{0,3})$/.test(exp) || (n === 0n && exp === '0')
                || n.toString(2).length * Number(exp) > MAX_BITS) return null;
            n **= BigInt(exp);
        }
        return negative ? -n : n;
    }
    function product() {
        let n = power();
        while (n !== null && (tokens[pos] === '*' || tokens[pos] === '/')) {
            const op = tokens[pos++];
            const r = power();
            if (r === null || (op === '/' && (!r || n % r !== 0n))) return null;
            n = op === '*' ? n * r : n / r;
            if (n.toString(2).length > MAX_BITS) return null;
        }
        return n;
    }
    function sum() {
        let n = product();
        while (n !== null && (tokens[pos] === '+' || tokens[pos] === '-')) {
            const op = tokens[pos++];
            const r = product();
            if (r === null) return null;
            n = op === '+' ? n + r : n - r;
        }
        return n;
    }
    const result = sum();
    return pos === tokens.length ? result : null;
}

function normalize(raw) {
    return raw.trim().replace(/[.,;:]$/, '')
        .replace(/\\(?:times|cdot)\b|[×·⋅]/g, '*').replace(/−/g, '-')
        .replace(/\\div\b|÷/g, '/').replace(/\\equiv\b/g, '≡')
        .replace(/\\(?:left|right)(?=[()])/g, '')
        .replace(/\^\{(\d+)\}/g, '^$1')
        .replace(/\\(?:[dt]?frac)\{(-?\d+)\}\{(\d+)\}/g, '($1/$2)')
        .replace(/\s+/g, ' ').trim();
}

function compareChain(raw, checks, listModulus) {
    let line = normalize(raw);
    // A scoped modulus applies to the whole equation. Some answers use =
    // rather than ≡ inside it. Only reject even that weaker interpretation.
    const suffix = line.match(/(?:\\pmod\s*\{(\d+)\}|\(\s*(?:\\?mod)\s+(\d+)\s*\)|\\mod\s+(\d+))$/);
    let modulus = null;
    if (suffix) {
        const m = suffix[1] || suffix[2] || suffix[3];
        if (!/^[1-9]\d{0,19}$/.test(m)) return;
        modulus = BigInt(m);
        line = line.slice(0, suffix.index).trim();
    }
    if (/[^\d\s()+*/^=≡-]/.test(line) || !/[=≡]/.test(line)) return;
    const parts = line.split(/([=≡])/).map(s => s.trim());
    const values = parts.filter((_, i) => i % 2 === 0).map(integer);
    if (values.includes(null)) return;
    for (let i = 1; i < values.length && checks.length < MAX_CHECKS; i++) {
        const congruent = parts[2 * i - 1] === '≡';
        const mod = modulus || listModulus;
        if (congruent && !mod) continue;
        const reduce = x => mod ? ((x % mod) + mod) % mod : x;
        const left = reduce(values[i - 1]);
        const right = reduce(values[i]);
        if (left.toString().length > 60 || right.toString().length > 60) continue;
        const relation = mod ? ' ≡ ' : ' = ';
        const expression = (parts[2 * i - 2] + relation + parts[2 * i]).replace(/\*/g, '×')
            + (mod ? ' (mod ' + mod + ')' : '');
        checks.push({ kind: mod ? 'congruence' : 'equality',
            expression, valid: left === right, left: String(left), right: String(right) });
    }
}

function arithmeticChecks(work) {
    const checks = [];
    // An explicit modulus heading may introduce a list of congruences.
    // Never carry it through prose, a differently scoped line or a new section.
    let listModulus = null;
    let inList = false;
    for (const raw of work.split('\n')) {
        if (checks.length >= MAX_CHECKS) break;
        const line = raw.trim();
        const bullet = /^[-*•]\s+/.test(line);
        if (line.length > 768 || DISPUTED.test(line)) {
            listModulus = null;
            inList = false;
            continue;
        }
        if (!line && !inList) continue;
        const display = /^(?:\$|\\[[(]|\d)/.test(line);
        if (!bullet && !display) {
            const heading = line.match(/^[#* ]*(?:find the order of \d+ )?mod(?:ulo)?\s+([1-9]\d{0,19})[.:* ]*$/i);
            listModulus = heading ? BigInt(heading[1]) : null;
            inList = false;
            if (heading) continue;
        } else {
            inList = true;
            if (/\b(?:p?mod|modulo)\b/i.test(line)) listModulus = null;
        }
        const span = /\$\$([^$]+)\$\$|\$([^$]+)\$|\\\((.+?)\\\)|\\\[(.+?)\\\]/g;
        const surrounding = raw.replace(span, ' ');
        const inline = surrounding !== raw;
        // A modulus outside the math delimiters has ambiguous scope.
        if (inline && /\b(?:[bp]?mod|modulo)\b/i.test(surrounding)) continue;
        for (const m of raw.matchAll(span)) {
            compareChain(m[1] || m[2] || m[3] || m[4], checks, listModulus);
        }
        // A leading dash followed by space may denote a list or negation.
        if (!inline && !bullet) compareChain(raw, checks, listModulus);
    }
    return checks;
}

function intermediateChecks(work) {
    const empty = { status: 'unchecked', checked: 0, failed: 0, examples: [] };
    if (typeof work !== 'string' || !work || work.length > MAX_WORK
        || /\b(?:incorrect|wrong|mistake|counterexample|instead|correction|corrected|erreur|rectifi\w*)\b|~~|\\cancel/i.test(work)) return empty;
    const checks = [...finiteSumChecks(work), ...arithmeticChecks(work)];
    if (!checks.length) return empty;
    const errors = checks.filter(check => !check.valid);
    return {
        status: errors.length ? 'contradiction' : 'no-conflict',
        checked: checks.length, failed: errors.length, examples: errors.slice(0, 3)
    };
}

module.exports = { intermediateChecks };
