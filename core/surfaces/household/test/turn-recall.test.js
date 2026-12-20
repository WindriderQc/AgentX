'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readTurnRecall } = require('../turn-recall');

function setup() {
  const log = [];
  const text = 'Et le lendemain ?';
  const notes = { search: async (query, options) => {
    log.push(['notes', query, options]);
    return { notes: ['family note'] };
  } };
  const readKnowledge = async () => { log.push(['documents']); return { context: 'approved passage' }; };
  return { log, args: { text, notes, readKnowledge, limit: 8, allowMissingNotes: true, parallel: true } };
}

test('both Family reads start together, finish once, and retain their places in the prompt', async () => {
  for (const first of ['notes', 'documents']) {
    const { args, log } = setup();
    const calls = {};
    for (const [label, owner, key] of [['notes', args.notes, 'search'], ['documents', args, 'readKnowledge']]) {
      const call = owner[key];
      owner[key] = (...params) => {
        const value = call(...params);
        return new Promise(resolve => { calls[label] = () => resolve(value); });
      };
    }
    let finished = false;
    const reading = readTurnRecall(args).then(result => { finished = true; return result; });
    assert.deepEqual(log, [['notes', args.text, { limit: 8 }], ['documents']]);
    calls[first]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    calls[first === 'notes' ? 'documents' : 'notes']();
    assert.deepEqual(await reading, { memories: ['family note'], knowledge: { context: 'approved passage' } });
    assert.equal(log.length, 2);
  }
});

test('a failed note read preserves the Family warning and blocks other lanes before document lookup', async () => {
  for (const parallel of [false, true]) {
    for (const allowMissingNotes of [false, true]) {
      const { args, log } = setup();
      args.notes.search = async () => { throw new Error('offline'); };
      const actual = await readTurnRecall({ ...args, parallel, allowMissingNotes });
      assert.deepEqual(actual, allowMissingNotes ? { memories: null, knowledge: { context: 'approved passage' } } : null);
      assert.equal(log.length, Number(allowMissingNotes));
    }
  }
});

test('sequential turns wait for note recall, personal search keeps its limit, disabled reads stay disabled', async () => {
  const { args, log } = setup();
  const reading = readTurnRecall({ ...args, parallel: false, personalVoice: true, allowMissingNotes: false });
  assert.deepEqual(log, [['notes', args.text, { limit: 4, minMatchedTerms: 2 }]]);
  await reading;
  assert.deepEqual(log[1], ['documents']);
  const disabled = { status: 'disabled', context: '' };
  const result = await readTurnRecall({ ...args, notesEnabled: false, readKnowledge: () => disabled });
  assert.deepEqual(result, { memories: [], knowledge: disabled });
  assert.equal(log.length, 2);
});

test('a missing note service cannot disable mandatory recall', async () => {
  const { args, log } = setup();
  assert.equal(await readTurnRecall({ ...args, notes: null, allowMissingNotes: false }), null);
  assert.deepEqual(log, []);
});
