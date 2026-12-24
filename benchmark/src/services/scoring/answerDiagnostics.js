'use strict';

const { numericEval } = require('../deterministicScorer');
const { scoreFormatCompliance } = require('./formatComplianceScorer');
const { validateSemanticOutput } = require('./semanticOutputValidators');

// The explorer reads historical snapshots, including untrusted patterns.
// Only these integer contracts have a built-in syntax check here.
const INTEGER_PATTERNS = new Map([
    ['^-?[0-9]+$', /^-?\d+$/], ['^-?\\d+$', /^-?\d+$/],
    ['^[0-9]+$', /^\d+$/], ['^\\d+$', /^\d+$/]
]);
const PAIR = /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/;

function hasUsableAnswer(result) {
    const cut = result?.truncation;
    return !!result && result.success !== false && !result.error && !result.infra_error
        && !cut?.truncation_invalidates_score && !cut?.input_truncated && !cut?.response_truncated
        && cut?.done_reason !== 'length' && !cut?.thinking_only_response && !cut?.thinking_budget_exhausted
        && typeof result.response === 'string' && result.response.trim() !== '';
}

// Unwrap one whole answer. A matching fragment in prose, a second answer or
// an earlier rejected value is insufficient evidence of the intended result.
function unwrap(text) {
    const fenced = text.match(/^```(?:[a-z][\w+-]*)?\r?\n([^`]+)\r?\n```$/i);
    const inline = text.match(/^(\*\*|`)([^\r\n]+)\1$/);
    return (fenced?.[1] ?? inline?.[2] ?? text).trim();
}

function decimal(text) {
    if (!/^-?\d+(?:\.\d+)?$/.test(text)) return false;
    // Avoid reporting equal values when conversion loses significant digits.
    const digits = text.replace(/[-.]/g, '').replace(/^0+/, '');
    return digits.length <= 15 && (Number(text) !== 0 || digits === '');
}

function numberCheck(text, key, contract, config) {
    const integer = contract.type === 'regex' && INTEGER_PATTERNS.get(contract.pattern);
    if (!decimal(key) || (contract.type !== 'number_only' && !integer)) return null;
    const formatCompliant = integer
        ? integer.test(text)
        : scoreFormatCompliance(text, contract).format_compliant;
    const value = unwrap(text)
        .replace(/^(\$\$?)([^$]+)\1$/, '$2')
        .replace(/^\\boxed\{([^{}]+)\}$/, '$1').trim();
    const tolerance = config.numeric_tolerance ?? 0.001;
    const contentCorrect = decimal(value) && Number.isFinite(tolerance) && tolerance >= 0
        ? numericEval(value, Number(key), { tolerance, relativeMatch: config.relative_match }).matched
        : null;
    return { kind: 'number', contentCorrect, formatCompliant };
}

function tupleCheck(text, key, contract, config) {
    const payload = unwrap(text);
    // Do not let an incomplete Markdown fence or lossy number conversion
    // turn an ambiguous payload into a match.
    const safePair = value => {
        const tokens = value.match(/-?\d+(?:\.\d+)?/g);
        return !value.includes('`') && tokens?.length === 2 && tokens.every(decimal);
    };
    const answer = safePair(payload) && safePair(key) && validateSemanticOutput(payload, key, config);
    // A failed parse has no comparison. A well-formed wrong pair still has
    // the expected shape even when the original exact template embeds values.
    const contentCorrect = answer?.comparison ? answer.matched : null;
    const formatCompliant = contract.type === 'exact' && PAIR.test(contract.template || key)
        ? PAIR.test(text) : null;
    return { kind: 'tuple', contentCorrect, formatCompliant };
}

function diagnoseAnswer(result) {
    if (!hasUsableAnswer(result)) return null;
    const config = result.deterministic_scoring || {};
    const contract = result.output_contract || {};
    const validator = config.semantic_validator || config.validator;
    const expected = result.expected_answer;
    const key = typeof expected === 'string' ? expected.trim()
        : config.type === 'numeric' && Number.isFinite(expected) && String(expected);
    if (!key) return null;
    const text = result.response.trim();
    if (validator === 'numeric_tuple') return tupleCheck(text, key, contract, config);
    if (validator) return null;
    if (config.type === 'numeric') return numberCheck(text, key, contract, config);

    // Closed keys only. Reuse the saved regex verdict without compiling the pattern.
    const pattern = contract.pattern;
    if (config.type !== 'exact' || contract.type !== 'regex' || typeof pattern !== 'string'
        || !pattern.startsWith('^') || !pattern.endsWith('$') || /[\r\n]/.test(key)) return null;
    const formatCompliant = typeof result.format_compliant === 'boolean' ? result.format_compliant : null;
    const candidate = unwrap(text);
    const same = config.case_sensitive ? candidate === key : candidate.toLowerCase() === key.toLowerCase();
    const contentCorrect = same ? true : formatCompliant && !/[\r\n]/.test(text) ? false : null;
    return { kind: 'exact', contentCorrect, formatCompliant };
}

module.exports = { diagnoseAnswer, hasUsableAnswer };
