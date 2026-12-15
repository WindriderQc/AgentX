'use strict';

const { isDeepStrictEqual } = require('node:util');
const { validateSemanticOutput } = require('./semanticOutputValidators');

// Evaluate the saved response and prompt snapshot. Never feed this diagnostic
// into the historical grade or into the decision to run a prompt again.
function jsonReference(snapshot) {
    const text = snapshot?.expected_answer;
    if (typeof text !== 'string' || !/^\s*[\[{]/.test(text)) return null;
    const type = snapshot.output_contract?.type;
    if (type && !['exact', 'json_schema', 'none'].includes(type)) return null;
    // Tool-use exercises can specify the output in the prompt alone.
    if ((!type || type === 'none') && snapshot.deterministic_scoring?.type !== 'json'
        && !/\bjson\b/i.test(snapshot.prompt || '')) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// JSON.parse silently keeps the last value of a duplicate property. Count
// neither an ambiguous answer nor a list of competing documents as correct.
function uniqueKeys(text) {
    const stack = [];
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)|[{}]/g)) {
        if (match[0] === '{') stack.push(new Set());
        else if (match[0] === '}') stack.pop();
        else if (match[1]) {
            const key = JSON.parse(match[0].slice(0, -1));
            const object = stack[stack.length - 1];
            if (object.has(key)) return false;
            object.add(key);
        }
    }
    return true;
}

function extractDocument(response) {
    // Retain only a single unambiguous object or array. Surrounding
    // Markdown or an explanation can invalidate format without losing content.
    const start = response.search(/[\[{]/);
    const end = Math.max(response.lastIndexOf('}'), response.lastIndexOf(']')) + 1;
    if (start < 0 || end <= start) return null;
    let json = response.slice(start, end);
    // A single fenced document can be surrounded by a discussion that
    // contains unrelated punctuation, e.g. [start, end] time intervals.
    const fence = '```';
    const parts = response.split(fence);
    if (parts.length === 3 && /^\s*(?:json\s*)?[\[{]/i.test(parts[1])) {
        const payload = parts[1].replace(/^\s*json/i, '').trim();
        if (!parts[0].includes(payload[0]) && !parts[2].includes(payload[0])) json = payload;
    }
    try {
        const value = JSON.parse(json);
        if (!uniqueKeys(json)) return null;
        const raw = response.trim() === json
            && !/[^ \t\n\r]/.test(response.slice(0, start) + response.slice(end));
        return { json, value, raw };
    } catch {
        return null;
    }
}

// For an exact template, distinguish a wrong value from wrong JSON layout.
// Preserve key order, value types, array lengths and whitespace outside text.
function layout(text) {
    return text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
        (token, colon) => {
            if (colon) return token;
            if (token.startsWith('"')) return '""';
            if (token === 'true' || token === 'false') return 'true';
            return token === 'null' ? token : '0';
        });
}

function matchesFormat(document, snapshot, expected) {
    if (!document.raw || Array.isArray(document.value) !== Array.isArray(expected)) return false;
    const contract = snapshot.output_contract || {};
    if (contract.type === 'exact') {
        const template = typeof contract.template === 'string' && contract.template
            ? contract.template : snapshot.expected_answer;
        return layout(snapshot.response) === layout(template);
    }
    if (contract.type === 'json_schema') {
        const required = contract.required_keys || contract.schema_keys || [];
        return Array.isArray(required) && required.every(key => Object.hasOwn(document.value, key))
            && (!contract.forbidden_extra_keys || Object.keys(document.value).every(key => required.includes(key)));
    }
    return true;
}

function diagnoseJson(result) {
    if (!result || result.success === false || result.infra_error || typeof result.response !== 'string') return null;
    const expected = jsonReference(result);
    if (!expected) return null;
    const document = extractDocument(result.response);
    if (!document) return { contentCorrect: false, formatCompliant: false, source: 'invalid' };
    // Use the original semantic validator for tasks where more than one
    // representation is correct (for example, jobs in any array order).
    const semantic = validateSemanticOutput(document.json, result.expected_answer, result.deterministic_scoring || {});
    const contentCorrect = semantic ? semantic.matched === true : isDeepStrictEqual(document.value, expected);
    return {
        contentCorrect,
        formatCompliant: matchesFormat(document, result, expected),
        source: document.raw ? 'raw' : 'wrapped'
    };
}

module.exports = { jsonReference, diagnoseJson };
