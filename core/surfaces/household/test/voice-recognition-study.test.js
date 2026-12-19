'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const script = require.resolve('../../../scripts/evaluate-voice-recognition');
const { evaluate } = require(script);

function study() {
  return { incumbent: 'fr', cases: [
    { id: 'a', split: 'search', reference: 'Hé Nestor, lis douze titres.', required: ['douze titres'],
      hypotheses: { fr: 'Lis deux titres', mixed: 'He Nestor lis 12 titres' } },
    { id: 'b', split: 'holdout', reference: 'Dors Nestor', required: [],
      hypotheses: { fr: 'Or Nestor', mixed: 'Dors Nestor' } }
  ] };
}

test('paired word errors, required phrases, wake and standby use the production French rules', () => {
  const result = evaluate(study());
  assert.equal(result.decision, 'review');
  assert.equal(result.finalist, 'mixed');
  assert.deepEqual(result.search.fr, { cases: 1, words: 5, errors: 3, wer: 0.6, required: 1, missing: 1,
    addressErrors: 1, controlErrors: 0, regressions: 0 });
  assert.equal(result.search.mixed.errors, 0);
  assert.equal(result.search.mixed.missing, 0);
  assert.equal(result.holdout.fr.controlErrors, 1);
  assert.equal(result.holdout.mixed.controlErrors, 0);
});

test('empty hypotheses count as deletions, WER is weighted by reference words and can exceed one', () => {
  const input = study();
  input.cases[0].hypotheses.fr = '';
  input.cases.push({ id: 'c', split: 'search', reference: 'douze', required: ['12'],
    hypotheses: { fr: 'quatre-vingt-douze autres mots', mixed: '12' } });
  const { search } = evaluate(input);
  assert.equal(search.fr.wer, 8 / 6);
  assert.equal(search.fr.missing, 2);
  assert.equal(search.mixed.wer, 0);
});

test('a new false wake, stop, standby, word error or missing term each veto a net gain', () => {
  for (const [reference, fr, mixed, required, field] of [
    ['Et Nestor raconte', 'Et Léon chante', 'Hé Nestor raconte', [], 'addressErrors'],
    ['Arrête ici', 'Parle ici', 'Arrête', [], 'controlErrors'],
    ['Dors ici Nestor', 'Parle avec Nestor', 'Dors Nestor', [], 'controlErrors'],
    ['Pas douze', 'Pas deux', 'Bien douze', ['pas', 'douze'], 'missing'],
    ['Il pleut', 'Il pleut', 'Il neige', [], 'errors']
  ]) {
    const input = study();
    input.cases.push({ id: 'c', split: 'search', reference, required, hypotheses: { fr, mixed } });
    const { decision, search, finalist, holdout } = evaluate(input);
    assert.ok(search.mixed.errors < search.fr.errors);
    assert.equal(search.mixed[field], 1);
    assert.equal(search.mixed.regressions, 1);
    assert.deepEqual({ decision, finalist, holdout }, { decision: 'keep', finalist: null, holdout: null });
  }
});

test('validation compares only the search winner with the incumbent and never tries a runner-up', () => {
  const input = study();
  input.cases[0].hypotheses.clean = 'Hé Nestor dis 12 titres';
  input.cases[1].hypotheses.clean = 'Dors Nestor';
  for (const value of ['Or Nestor', '']) {
    input.cases[1].hypotheses.mixed = value;
    const report = evaluate(input);
    assert.equal(report.finalist, 'mixed');
    assert.deepEqual(Object.keys(report.holdout), ['fr', 'mixed']);
    assert.equal(report.decision, 'keep');
  }
  input.cases[0].hypotheses.mixed = input.cases[0].hypotheses.fr = input.cases[0].hypotheses.clean;
  assert.equal(evaluate(input).holdout, null);
});

test('an unpaired, malformed or oversized study is rejected', () => {
  for (const mutate of [
    x => { x.incumbent = 'auto'; },
    x => { x.cases.pop(); },
    x => { x.cases[0].split = 'holdout'; },
    x => { x.cases[1].split = 'other'; },
    x => { x.cases[1].id = 'a'; },
    x => { x.cases[1].reference = 'HE NESTOR LIS 12 TITRES'; },
    x => { x.cases[0].reference = ' '; },
    x => { x.cases[0].required = ['douze', '12']; },
    x => { x.cases[0].required = ['absent']; },
    x => { x.cases[0].required = ['']; },
    x => { x.cases[0].required = 'titres'; },
    x => { x.cases[0].audio = 'x'; },
    x => { x.cases[0].hypotheses.fr = null; },
    x => { x.cases[0].hypotheses.fr = 'x'.repeat(1025); },
    x => { x.cases[0].hypotheses.fr = 'm '.repeat(129); },
    x => { delete x.cases[1].hypotheses.mixed; },
    x => { for (const row of x.cases) row.hypotheses.private = 'x'; },
    x => { for (const row of x.cases) delete row.hypotheses.mixed; }
  ]) {
    const input = study();
    mutate(input);
    assert.throws(() => evaluate(input), /Invalid recognition study/);
  }
});

test('stdin emits only aggregate metrics or a generic failure, including for malformed JSON', () => {
  const run = input => spawnSync(process.execPath, [script], { input, encoding: 'utf8' });
  const input = study();
  input.cases[0].id = 'privateId';
  input.cases[0].hypotheses.fr = 'privateText';
  const ok = run(JSON.stringify(input));
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr, '');
  assert.deepEqual(JSON.parse(ok.stdout), evaluate(input));
  assert.doesNotMatch(ok.stdout, /Nestor|douze|titres|private/i);
  for (const data of ['{"privateText":', JSON.stringify({ ...input, privateId: true }), Buffer.from([255])]) {
    const bad = run(data);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.equal(bad.stderr, 'Invalid recognition study\n');
  }
});
