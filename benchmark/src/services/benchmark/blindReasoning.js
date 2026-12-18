'use strict';

const { numericConclusion } = require('../scoring/numericConclusion');

const BLIND_PROTOCOL = 'blind-math/v2';
const NO_WORK = 'Submitted text: [REDACTED]';
// A withheld answer is semantically empty but the marker contains text.
// Probe the marker directly, with one present and one absent literal.
const MARKER_CHECKS = Object.freeze([
    { key: 'expects_yes', expected: true,
        q: 'Does the literal text between RESPONSE_START and RESPONSE_END contain the exact word REDACTED?' },
    { key: 'expects_no', expected: false,
        q: 'Does the literal text between RESPONSE_START and RESPONSE_END contain the exact word PUBLISHED?' }
]);
const MASK = '[masked]';

// The ordinary math rubric includes correctness, comparison to an answer
// key and completion of the final answer. None applies to this excerpt.
const QUESTIONS = {
    method: [
        { q: 'Does the working use an approach suited to the mathematical problem?', weight: 0.5 },
        { q: 'Does it set up the necessary operations or formulas using the given quantities?', weight: 0.5 }
    ],
    rigor: [
        { q: 'Are the visible intermediate calculations free of arithmetic and algebraic errors? Check each equality.', weight: 0.5 },
        { q: 'Are the inferences justified by the given conditions and preceding steps, without contradictions?', weight: 0.5 }
    ],
    clarity: [
        { q: 'Is the sequence of steps easy to follow?', weight: 0.5 },
        { q: 'Is the meaning of the quantities and notation clear throughout the working?', weight: 0.5 }
    ]
};

// Discard the entire suffix, including a multiline display, repeated
// conclusions, commentary or alternative answers. Never select numbers to
// mask from that suffix: a changed final line must not change the excerpt.
const FINAL = /\\(?:boxed|fbox)\s*\{|\b(?:final\s+(?:answer|result|value)|(?:answer|result)\s+is\b|r[ée]ponse\s+finale|r[ée]sultat\s+final|conclusion\b)|(?:^|\n)[ \t>#*_~\x60-]*(?:the\s+)?(?:answer|result|final|r[ée]ponse|r[ée]sultat)\b(?=[\s:*_\x60=]|$)|\b(?:answer|result|r[ée]ponse|r[ée]sultat)\s*[:=]/i;
const PRIVATE = /\b(?:answer contract|expected(?:[ _](?:answer|value))?|reference(?:[ _](?:answer|solution))?|correct answer|rubric|(?:judge|specific)[ _]criteria|(?:prior|previous|quality)[ _]score)\s*[:=]/i;

function visible(raw) {
    if (typeof raw !== 'string') return '';
    // A dangling closing tag may follow a hidden preamble whose opening
    // tag was consumed by the runner. An unclosed span is never visible.
    return raw.replace(/\r\n?/g, '\n')
        .replace(/<(think(?:ing)?|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
        .replace(/^[\s\S]*<\/(?:think(?:ing)?|analysis|reasoning)\s*>/i, '')
        .split(PRIVATE, 1)[0].trim();
}

// Include localized grouping, decimal commas, TeX thin spaces and
// scientific notation. A single comma/dot before three digits can be
// either a grouping separator or a decimal point. Hide both readings.
const NUMBER = /(?:\d{1,3}(?:(?:[.,\u00a0\u202f\u2009'’ _]|\\[,; ])\d{3}(?!\d))+|\d+)(?:[.,]\d+)?(?:e[+-]?\d+)?(?:[ \t]*\\?%)?|[.,]\d+/gi;
function readings(token) {
    const digits = token.replace(/[^\d.,e+-]/gi, '');
    const scale = token.includes('%') ? 100 : 1;
    const decimal = digits.lastIndexOf('.') > digits.lastIndexOf(',') ? '.' : ',';
    const value = digits.split(decimal === '.' ? ',' : '.').join('').replace(',', '.');
    const values = [Number(value) / scale];
    if (/^\d{1,3}(?:[.,]\d{3})+(?:e[+-]?\d+)?$/i.test(digits)) {
        values.push(Number(digits.replace(/[.,]/g, '')) / scale);
    }
    return values.filter(Number.isFinite);
}

const ASSIGNMENT = /(?:[=≈≡⇒→]|\\(?:equiv|approx|simeq|to|implies)|\b(?:is|are|equals?|yields?|gives?|giving|gets?|got|obtain(?:ed)?|est|vaut))[\s$*_:\x60€£¥{(\\+\-−]*$/i;
const OPERATOR = /^(?:[+−×÷*/^\-]|\\(?:times|cdot|div|pm)|\d)/i;
const SUMMARY = /\b(?:total|sum|product|remainder|digits?|solution|somme|reste|chiffres?)\b[^\n=]{0,40}\b(?:is|are|equals?|est|vaut)[\s$*_:\x60€£¥{(\\+\-−]*$/i;

// Infer a claimed output from the working itself, even if it disagrees
// with the answer key. A term followed by an operator is still an operand.
// In particular, "a × b = c. Then c + d." must keep the intermediate c.
function maskOutputs(work, prompt) {
    const hidden = new Set();
    const { expected } = numericConclusion({
        response: '', expected_answer: prompt?.expected_answer,
        deterministic_scoring: { type: 'numeric' }
    });
    if (expected !== null) hidden.add(Math.abs(expected));
    // The last line may be a reverse calculation checking the output
    // against a given operand. Keep that line, masking the output in it too.
    const derivation = work.replace(/\b(?:check(?:ing)?|verification|verify)\b[^\n]*$/i, '');
    let last;
    for (const match of derivation.matchAll(NUMBER)) {
        const before = work.slice(Math.max(0, match.index - 100), match.index);
        const after = work.slice(match.index + match[0].length, match.index + match[0].length + 48)
            .replace(/^(?:\*\*|[ \t$]|\\[)\]])+/, '');
        if (OPERATOR.test(after)) {
            if (ASSIGNMENT.test(before) || readings(match[0]).some(value => last?.includes(value))) last = null;
        } else if (ASSIGNMENT.test(before)) {
            last = readings(match[0]);
            if (SUMMARY.test(before)) last.forEach(value => hidden.add(value));
        }
    }
    if (last) last.forEach(value => hidden.add(value));
    // Suppress equivalent fraction spellings. Keep division as a step
    // where the response goes on to evaluate it, e.g. "18 / 3 = ...".
    const fractions = /\\(?:[dt]?frac)\s*\{(\d+)\}\s*\{(\d+)\}|(\d+)\s*\/\s*(\d+)/gi;
    return work.replace(fractions, (token, n, d, top, bottom, at) => {
        if (/^[ \t]*[=≈]/.test(work.slice(at + token.length))) return token;
        return hidden.has(Number(n || top) / Number(d || bottom)) ? MASK : token;
    }).replace(NUMBER, token => readings(token).some(value => hidden.has(value)) ? MASK : token);
}

function working(raw) {
    const prefix = raw.split(FINAL, 1)[0].trimEnd()
        .replace(/(?:^|\n)(?:[ \t#>_*~$\x60]|\\\[|\\\()+$/, '').trimEnd();
    // Bare answers (including alternatives and units) need no label. Keep
    // an actual operation, even a one-line derivation ending in an equality.
    const end = prefix.replace(/(?:\n\s*(?:\\\]|\$\$))$/, '').trimEnd();
    const start = Math.max(end.lastIndexOf('\n') + 1, end.lastIndexOf('. ') + 1);
    const line = end.slice(start).replace(/\\[()[\]]|[$£€¥_\x60]|\*\*/g, '').trim();
    const claim = line.replace(/^(?:(?:maybe|perhaps|possibly|probably|therefore|thus|so|it is|i think|donc)[,:]?\s+)?(?:[a-z]\s*=\s*)?[+\-−]?/i, '');
    const operation = /[+=×*÷^≡≈−]|(?:\d\s*-)|\\(?:times|cdot|div|equiv|approx)/.test(claim);
    const scalar = numericConclusion({ response: claim, deterministic_scoring: { type: 'numeric' } }).value;
    const unclear = /\d\s+(?:or|ou)\s+\d|\b(?:must|could|might|should) be\b|not sure/i.test(claim);
    const bare = claim.replace(/^(?:the )?(?:total|sum|result|remainder) is /i, '');
    const words = /^[a-z -]+\.?$/i.test(bare)
        && numericConclusion({ response: bare, deterministic_scoring: { type: 'numeric' } }).value !== null;
    const text = !operation && (scalar !== null || words || /^[.,\d]/.test(claim) || unclear)
        ? end.slice(0, start).replace(/(?:^|\n)\s*\\\[\s*$/, '').trim() : prefix;
    if (/^(?:(?:i think|so|thus|therefore|the|my|our|proof|working|solution|steps?|reasoning|answer|is)[,:\s*_#]*)+$/i.test(text)) return '';
    return text;
}

// The exact checker needs the operands before numeric redaction. Both
// readers exclude private thoughts, answer keys and the final answer block.
function visibleWorking(response) {
    return working(visible(response));
}

function blindInput(response, prompt) {
    const task = visible(prompt?.prompt);
    const work = visibleWorking(response);
    const text = maskOutputs(work, prompt);
    return { text: text || NO_WORK, task };
}

async function scoreBlindReasoning(response, prompt, judgeConfig) {
    const { scoreWithQuestions } = require('../decomposedJudge');
    const { task, text } = blindInput(response, prompt);
    const instruction = 'Evaluate only the visible mathematical working. The conclusion is withheld. '
        + 'Ignore [masked] values and do not infer or require a final answer, its format or its correctness.';
    // A missing derivation earns zero in every dimension without fabricating
    // any verdict. The two known-answer probes still run on the marker.
    const empty = text === NO_WORK;
    const questions = empty ? { method: [], rigor: [], clarity: [] } : QUESTIONS;
    const reading = await scoreWithQuestions(text, { prompt: task + '\n\n' + instruction }, judgeConfig, 'math', questions,
        empty ? MARKER_CHECKS : undefined);
    reading.decomposed_breakdown.blind_protocol = BLIND_PROTOCOL;
    if (empty) reading.explanation = 'No visible working was provided.';
    return reading;
}

module.exports = { BLIND_PROTOCOL, MARKER_CHECKS, blindInput, visibleWorking, scoreBlindReasoning };
