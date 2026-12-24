'use strict';

// Paired, offline evaluation only. Never include observations in reports or errors.
const { controlWords, WakeWindow, isStopControl } = require('../public/js/voice/voice-capture');
const { frenchNumber } = require('../public/js/voice/spoken-time');

const PROFILES = ['fr', 'mixed', 'fr-en', 'auto', 'gain', 'trimmed', 'normalized', 'filtered', 'clean'];
const numbers = new Map([['une', '1'], ['quatre vingt', '80']]);
for (let n = 0; n <= 100; n++) numbers.set(controlWords(frenchNumber(n)), String(n));

function check(condition) {
  if (!condition) throw new Error('Invalid recognition study');
}

function fields(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function words(text) {
  check(typeof text === 'string' && text.length <= 1024);
  const tokens = controlWords(text.replace(/(^|\s)[−-](?=\d)/gu, '$1moins ')).split(' ').filter(Boolean);
  check(tokens.length <= 128);
  // Collapse the longest number first so « douze » cannot match « quatre-vingt-douze ».
  const result = [];
  for (let i = 0; i < tokens.length;) {
    let end = Math.min(i + 5, tokens.length);
    while (end > i + 1 && !numbers.has(tokens.slice(i, end).join(' '))) end--;
    result.push(numbers.get(tokens.slice(i, end).join(' ')) ?? tokens[i]);
    i = end;
  }
  return result;
}

function contains(tokens, phrase) {
  return (' ' + tokens.join(' ') + ' ').includes(' ' + phrase + ' ');
}

function validate(input) {
  fields(input, ['incumbent', 'cases']);
  const { incumbent, cases } = input;
  check(Array.isArray(cases) && cases.length >= 2 && cases.length <= 256);
  const first = cases[0]?.hypotheses;
  const profiles = PROFILES.filter(key => first && Object.hasOwn(first, key));
  check(profiles.length >= 2 && profiles.includes(incumbent));
  const ids = new Set(), prompts = new Map();
  const splits = { search: [], holdout: [] };
  for (const item of cases) {
    fields(item, ['id', 'split', 'reference', 'required', 'hypotheses']);
    const { id, split, reference, required, hypotheses } = item;
    check(typeof id === 'string' && id.trim() && id.length <= 64 && !ids.has(id));
    ids.add(id);
    check(split === 'search' || split === 'holdout');
    fields(hypotheses, profiles);
    for (const profile of profiles) words(hypotheses[profile]);
    const tokens = words(reference);
    check(tokens.length && Array.isArray(required) && required.length <= 16);
    const key = tokens.join(' ');
    check(!prompts.has(key) || prompts.get(key) === split);
    prompts.set(key, split);
    const phrases = required.map(value => words(value).join(' '));
    check(new Set(phrases).size === phrases.length && phrases.every(p => p && contains(tokens, p)));
    splits[split].push({ reference, tokens, phrases, hypotheses });
  }
  check(splits.search.length && splits.holdout.length);
  return { profiles, ...splits };
}

// Word-level Levenshtein distance, one row per prefix of the reference.
function distance(reference, actual) {
  let row = Array.from({ length: actual.length + 1 }, (_, j) => j);
  for (const word of reference) {
    const next = [row[0] + 1];
    for (let j = 0; j < actual.length; j++) {
      next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + Number(word !== actual[j])));
    }
    row = next;
  }
  return row[actual.length];
}

function classify(text) {
  const wake = new WakeWindow().accept(text, false, 'fr');
  return {
    address: wake.activated ? (wake.text ? 'joined' : 'alone') : 'none',
    control: isStopControl(text) ? 'stop' : wake.standby ? 'standby' : 'none'
  };
}

function score(cases, profiles, incumbent) {
  const metrics = Object.fromEntries(profiles.map(profile => [profile, {
    cases: cases.length, words: 0, errors: 0, required: 0, missing: 0, addressErrors: 0, controlErrors: 0, regressions: 0
  }]));
  for (const { reference, tokens, phrases, hypotheses } of cases) {
    const expected = classify(reference);
    const results = profiles.map(profile => {
      const text = hypotheses[profile], actual = words(text), heard = classify(text);
      const errors = distance(tokens, actual), missing = phrases.filter(p => !contains(actual, p));
      const m = metrics[profile];
      m.words += tokens.length;
      m.errors += errors;
      m.required += phrases.length;
      m.missing += missing.length;
      m.addressErrors += Number(heard.address !== expected.address);
      m.controlErrors += Number(heard.control !== expected.control);
      return { profile, errors, missing, ...heard };
    });
    const base = results.find(r => r.profile === incumbent);
    // A gain elsewhere cannot offset even one lost phrase or newly wrong decision.
    for (const result of results) {
      if (result.errors > base.errors || result.missing.some(p => !base.missing.includes(p))
        || (result.address !== base.address && result.address !== expected.address)
        || (result.control !== base.control && result.control !== expected.control)) {
        metrics[result.profile].regressions++;
      }
    }
  }
  for (const m of Object.values(metrics)) m.wer = m.errors / m.words;
  return metrics;
}

function evaluate(input) {
  const { profiles, search, holdout } = validate(input);
  const { incumbent } = input;
  const scores = score(search, profiles, incumbent);
  const improves = (series, profile) => !series[profile].regressions && series[profile].errors < series[incumbent].errors;
  const finalist = profiles.filter(p => improves(scores, p)).sort((a, b) => scores[a].errors - scores[b].errors)[0] ?? null;
  const validation = finalist ? score(holdout, [incumbent, finalist], incumbent) : null;
  const decision = validation && improves(validation, finalist) ? 'review' : 'keep';
  return { incumbent, decision, finalist, search: scores, holdout: validation };
}

async function main() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    check(bytes <= 2 * 1024 * 1024);
    chunks.push(chunk);
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  process.stdout.write(JSON.stringify(evaluate(input)) + '\n');
}

if (require.main === module) main().catch(() => {
  // JSON.parse and decoding errors can contain the caller's transcript.
  process.stderr.write('Invalid recognition study\n');
  process.exitCode = 1;
});

module.exports = { evaluate };
