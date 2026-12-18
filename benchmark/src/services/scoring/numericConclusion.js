'use strict';

// This is a read of the visible answer, independent of the persisted grade.
// Never search a response for a reference number or use it to resolve a tie.
const DECIMAL = /[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/i.source;
const LITERAL = new RegExp('^(' + DECIMAL + ')(?:[ \\t]*/[ \\t]*(' + DECIMAL + '))?([ \\t]*%)?', 'i');
const DISPUTED = /\b(?:not|never|incorrect|wrong|false|rejected|unknown|uncertain|guess|option|maybe|perhaps|possibly|could be|might be|either|between|at (?:least|most)|(?:less|more|greater) than)\b|n['’]t\b|\b(?:isnt|wasnt|dont|cannot)\b/i;
const NEXT_CHOICE = /^(?:or\b|and\b|to\b|through\b|instead\b|actually\b|alternatively\b|rather\b|[–—-]\s*\d)/i;

function clean(raw) {
    if (typeof raw !== 'string' || raw.length > 65536) return '';
    return raw.replace(/\r\n?/g, '\n')
        .replace(/−/g, '-')
        .replace(/\\(?:left|right)\b|\\[()[\]]|\\(?=[%$])/g, '')
        .replace(/\\(?:d|t)?frac\s*\{([+-]?[\d.]+)\}\s*\{([+-]?[\d.]+)\}/g, '$1/$2')
        .replace(/\\boxed\s*\{([^{}]*)\}/g, ' boxed: $1 ')
        .replace(/(?<=\d)(?:\*\*|[$€£¥\x60])(?=\d)/g, ' ')
        .replace(/\*\*|[$€£¥\x60]/g, '')
        .replace(/\bpercent\b/gi, '%')
        .replace(/\b((?:answer|result|value)[ \t]*(?:is:?|:|=))[ \t]*\n\s*/gi, '$1 ')
        .replace(/[ \t]+/g, ' ').trim();
}

function decimal(raw) {
    const n = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return null;
    if (n === 0 && /[1-9]/.test(raw.split(/e/i)[0])) return null;
    return n;
}

// A space distinguishes the separator from a decimal or grouping comma.
// Require exactly one fraction and one equal decimal, in either order.
// Compare the digits before rounding or applying the reference tolerance.
function fractionAndDecimal(text) {
    const forms = text.replace(/\.$/, '').split(', ');
    if (forms.length !== 2) return null;
    if (!forms[0].includes('/')) forms.reverse();
    const fraction = forms[0].trim().match(/^([+-]?\d{1,16}) ?\/ ?([+-]?\d{1,16})$/);
    const point = forms[1].match(/^[+-]?\d{0,16}\.(\d{1,32})$/);
    if (!fraction || !point || decimal(fraction[1]) === null || !decimal(fraction[2])) return null;
    const scaled = BigInt(fraction[1]) * 10n ** BigInt(point[1].length);
    return scaled === BigInt(forms[1].replace('.', '')) * BigInt(fraction[2]) ? decimal(forms[1]) : null;
}

// Read a complete small English cardinal, never a fragment of a longer
// number ("one hundred") or an operand from the surrounding explanation.
const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

function cardinal(text) {
    const words = text.toLowerCase().match(/^(?:(minus|negative) )?([a-z]+)(?:[- ]([a-z]+))?\.?$/);
    if (!words) return null;
    const [, minus, first, last] = words;
    let n = SMALL.indexOf(first);
    if (n >= 0 && last) return null;
    if (n < 0) {
        const tens = TENS.indexOf(first);
        const units = last ? SMALL.indexOf(last) : 0;
        if (tens < 0 || (last && (units < 1 || units > 9))) return null;
        n = (tens + 2) * 10 + units;
    }
    return minus ? -n : n;
}

// An observation can include its timestamp. Only discard the timestamp
// when the prompt demonstrates the same tuple schema and explicitly asks
// for a scalar aggregate, never for a time, a duration or a pair.
const OBSERVATION = /\((?:[01]?\d|2[0-3]):[0-5]\d *, *([+-]?\d+(?:\.\d+)?)\)/;
function observation(text, row) {
    const pair = text.match(OBSERVATION);
    if (!pair || pair[0] !== text || row.output_contract?.type !== 'number_only') return null;
    if (typeof row.prompt !== 'string') return null;
    const question = row.prompt.split(/\n\s*Answer contract:/i, 1)[0];
    if (!/\b(?:sum|average|mean|median|total|minimum|maximum)\b/i.test(question)
        || /\b(?:time|when|duration|interval|pair|tuple|timestamp)\b/i.test(question)) return null;
    const examples = question.match(new RegExp(OBSERVATION.source, 'g'));
    return examples?.length >= 2 ? decimal(pair[1]) : null;
}

// Consume one scalar, possibly restated in equivalent representations.
// A range, an unfinished expression, a second value or a rejection is not one.
function scalar(text, allowUnits = false) {
    let value = null;
    let rest = text.trim().replace(/^(?:boxed:\s*)?(?:[a-z]\s*=\s*)?/i, '');
    if (/^[a-z]/i.test(rest)) return cardinal(rest);
    if (rest.includes(', ')) return fractionAndDecimal(rest);
    while (rest) {
        const token = rest.match(LITERAL);
        if (!token) return null;
        const n = decimal(token[1]);
        const d = token[2] ? decimal(token[2]) : 1;
        if (n === null || !d) return null;
        const next = n / d / (token[3] ? 100 : 1);
        if (!Number.isFinite(next) || Math.abs(next) > Number.MAX_SAFE_INTEGER || (next === 0 && n !== 0)) return null;
        if (value !== null && next !== value) return null;
        value = next;
        rest = rest.slice(token[0].length).trim();
        if (!rest || rest === '.') return value;
        const join = rest.match(/^(?:=|≈|or\b|\((?:(?:or|about|approximately)\b)?)\s*/i);
        if (join) {
            rest = rest.slice(join[0].length);
            if (join[0].startsWith('(')) {
                if (!rest.endsWith(')')) return null;
                rest = rest.slice(0, -1).trim();
            }
            continue;
        }
        if (!allowUnits || DISPUTED.test(rest) || NEXT_CHOICE.test(rest)
            || /^(?:e|is|was|would|could|might|should|appears|seems)\b/i.test(rest)
            || /\b(?:plus|minus|times|divided|out of|over|or|and|thousand|million|billion|squared|cubed)\b/i.test(rest)
            || !/^[\p{L}][\p{L} '\-]*\.?$/u.test(rest)) return null;
        return value;
    }
    return null;
}

function consistent(values) {
    return values.length && values.every(v => v === values[0]) ? values[0] : null;
}

function reference(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) && Math.abs(raw) <= Number.MAX_SAFE_INTEGER ? raw : null;
    const text = clean(raw);
    // Authoring conventions include "value. derivation" and an equation
    // whose last equality gives the result.
    const [first, following] = text.split(/\.\s+/, 2);
    const leading = scalar(first);
    if (leading !== null) return following && scalar(following) !== null ? null : leading;
    if (DISPUTED.test(text) || /\bor\b/i.test(text)) return null;
    return conclusion(text);
}

// A terminal probability block can give the same value as fractions,
// decimal and percentage. Check the written digits, independently of the
// answer key and its tolerance. Never use the event's argument as a value.
function probabilityBlock(claim, sentence, lines) {
    const line = lines.at(-3);
    if (!line?.endsWith(sentence) || !/^(?:#{1,6} )?(?:\d+\. )?$/.test(line.slice(0, -sentence.length))) return null;
    const equation = claim.match(/^P\( *[a-z] *= *\d+ *\) *= *(\d+ *\/ *\d+(?: *= *\d+ *\/ *\d+)*)$/i);
    const point = lines.at(-2).match(/^decimal(?: form)?: *(\d{1,2}\.\d{1,32})$/i);
    const percent = lines.at(-1).match(/^percentage: *(\d{1,3})(?:\.(\d{1,32}))? *%\.?$/i);
    if (!equation || !point || !percent) return null;
    const [whole, digits] = point[1].split('.');
    const numerator = BigInt(whole + digits);
    const scale = 10n ** BigInt(digits.length);
    const tail = percent[2] || '';
    if (numerator > scale || numerator * 100n * 10n ** BigInt(tail.length) !== BigInt(percent[1] + tail) * scale) return null;
    const value = decimal(point[1]);
    return equation[1].split(/ *= */).every(f => fractionAndDecimal(f + ', ' + point[1]) === value) ? value : null;
}

// A count followed by a restatement of the sampling problem is one
// conclusion only if the group size, selection size and count all agree.
function selectionCount(equation, sentence) {
    const count = equation.match(/^C\( *(\d+) *, *(\d+) *\) *= *(\d+)\.?$/i);
    const words = sentence.match(/^there are (\d+) (?:different )?ways to choose (?:a [a-z]+ of )?(\d+)(?: [a-z]+)? from (?:a [a-z]+ of )?(\d+)\.?$/i);
    if (!count || !words || DISPUTED.test(sentence) || /\b(?:minimum|maximum|multiple|pair|factor|half|quarter|dozen)\b/i.test(sentence)
        || count[1] !== words[3] || count[2] !== words[2] || count[3] !== words[1]) return null;
    return decimal(count[3]);
}

// An explicit label outranks working. Keep conflicting labels together
// and keep an unreadable claim from falling back to an intermediate step.
const LABEL = /\b(?:(?:(?:final|exact)\s+(?:answer|result|value)|answer|result)\s*(?:is\b|of\b|equals\b|:|=|(?=[+-]?\.?\d))|boxed:)\s*:?\s*/i;
const SUMMARY = /^(?:therefore|thus|consequently|so)\b|\bthere (?:are|is)\b/i;

function labelled(sentence, label, lines) {
    if (DISPUTED.test(sentence)) return null;
    const claim = sentence.slice(label.index + label[0].length).replace(/^(?:exactly |simply |boxed: )/i, '');
    if (/^P\(/i.test(claim)) return label.index === 0 ? probabilityBlock(claim, sentence, lines) : null;
    // A labelled final block can restate the quantity before the scalar.
    // Keep the whole claim so alternatives and corrections still abstain.
    const restatement = claim.match(/^the (?:sum|total|product|difference|quotient|remainder) (?:is|equals) (.+)$/i);
    if (restatement) return scalar(restatement[1], true);
    const value = scalar(claim, true);
    if (value !== null) return value;
    // A label can contain the entire calculation. Do not interpret a
    // contradiction like "3 = 4" as a derivation.
    const terms = claim.replace(/\\times|\\cdot\b/g, '*').replace(/\\cdots/g, '...').split('=');
    if (terms.length !== 2 || !/^[0-9.+*/ -]+$/.test(terms[0]) || !/\d *[+*-] *\d/.test(terms[0])) return null;
    return scalar(terms[1], true);
}

function conclusion(text) {
    if (!text) return null;
    const standalone = cardinal(text);
    if (standalone !== null) return standalone;
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
    const rawLines = new Set(lines);
    const last = lines.at(-1);
    const previous = lines.at(-2) || '';
    const sentences = text.split(/(?<=\.)\s+|[;\n]+/).map(s => s.trim()).filter(Boolean);
    if (!sentences.length) return null;
    const closing = sentences.at(-1);
    if (/\b(?:no answer|cannot determine|not sure|don't know|choose one|also possible|try \d)\b/i.test(closing)) return null;
    if (DISPUTED.test(closing) && (/\d/.test(closing) || /\b(?:wrong|incorrect|not|unknown|uncertain)\b/i.test(closing))) return null;
    // Preserve sentence boundaries when checking for split alternatives.
    if (sentences.some(s => /^(?:or\b|(?:no|in fact|alternatively|actually|instead|rather|correction)\b[:, ]+(?:(?:it )?(?:is|was) )?[+\-.\d])/i.test(s))) return null;
    if (/\b(?:or|and|to|through|not)\b[: ]*\n\s*[+\-.\d]/i.test(text)) return null;
    const first = scalar(sentences[0]);
    const second = scalar(sentences[1] || '');
    if (first !== null && second !== null && first !== second) return null;
    const explicit = [];
    let unfinished = false;
    const summary = [];
    const prose = [];
    const equations = [];
    if (/^C\(/i.test(previous) && /^there are \d+\D+\d/i.test(last)) {
        summary.push(selectionCount(previous, last));
    }
    for (const sentence of sentences) {
        const tail = sentence.match(/(?:^|\b(?:exactly|get|gives|yields|obtain|got) )([a-z -]{1,35}) as (?:the |my |our )?(?:final )?(?:answer|result)\.?$/i);
        if (tail) {
            explicit.push(DISPUTED.test(sentence) ? null : cardinal(tail[1].trim().replace(/^exactly /i, '')));
            continue;
        }
        const label = sentence.match(LABEL);
        if (label) {
            const value = labelled(sentence, label, lines);
            if (value === null && /^result is\b/i.test(label[0]) && sentence.endsWith('...')) {
                unfinished = true;
                continue;
            }
            unfinished = false;
            explicit.push(value);
            continue;
        }
        if (DISPUTED.test(sentence)) continue;
        const bare = /^[+\-.\d]/.test(sentence) ? scalar(sentence) : null;
        if (bare !== null && (sentence === sentences.at(-1) || rawLines.has(sentence))) {
            summary.push(bare);
            continue;
        }
        // In prose consider a complete scalar following a predicate. A
        // numeral in a date, question or incidental count is insufficient.
        const predicates = /\b(?:is|are|equals|yields|gives|value of)\s+(?:exactly\s+)?(?:an?\s+)?(?=[+\-.\d]|[a-z]\s*=)/gi;
        let start = -1;
        for (const cue of sentence.matchAll(predicates)) {
            if (start >= 0 && /\b(?:or|and)\b/i.test(sentence.slice(start, cue.index))) {
                start = -1;
                break;
            }
            start = cue.index + cue[0].length;
        }
        if (start >= 0) {
            const value = scalar(sentence.slice(start), true);
            if (value === null && sentence === closing && /\bor\b/i.test(sentence)) return null;
            if (value !== null) (SUMMARY.test(sentence) ? summary : prose).push(value);
        }
        const equal = sentence.lastIndexOf('=');
        if (equal >= 0 && !/(?:\b(?:or|and)\b|[,;])\s*(?:\w+\s*)?=/i.test(sentence)) {
            const lhs = sentence.slice(0, equal).trim();
            if (lhs.match(LITERAL)?.[0] === lhs) continue;
            const arithmetic = /(?:[0-9)]\s*[-+×*÷/]\s*[(\d]|\\(?:times|cdot))/.test(lhs);
            if (!arithmetic && lhs.includes('=')) continue;
            const value = scalar(sentence.slice(equal + 1), true);
            if (value !== null) (arithmetic && sentence === sentences.at(-1) ? summary : equations).push(value);
        }
    }
    if (scalar(last) !== null && (DISPUTED.test(previous)
        || /(?:\b(?:or|and|to|through)\b|[-–—])\s*:?$/i.test(previous))) return null;
    if (unfinished) return null;
    if (explicit.length) return consistent([...explicit, ...summary]);
    if (summary.length) return consistent(summary);
    return consistent(prose.length ? prose : equations);
}

function numericConclusion(row) {
    const config = row?.deterministic_scoring;
    if (config?.type !== 'numeric') return { correct: null, value: null, expected: null };
    const text = clean(row.response);
    const value = row.response_truncated || row.truncation?.response_truncated
        ? null : observation(text, row) ?? conclusion(text);
    const expected = reference(row.expected_answer);
    const tolerance = config.numeric_tolerance ?? 0.001;
    let correct = null;
    if (value !== null && expected !== null && Number.isFinite(tolerance) && tolerance >= 0) {
        const delta = Math.abs(value - expected);
        correct = (config.relative_match && expected !== 0 ? delta / Math.abs(expected) : delta) <= tolerance;
    }
    return { correct, value, expected };
}

module.exports = { numericConclusion };
