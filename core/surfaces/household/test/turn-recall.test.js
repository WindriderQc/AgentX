'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readTurnRecall, deferredRecall, selectedContext, completeContext } = require('../turn-recall');

function setup() {
  const log = [];
  const text = 'Et le lendemain ?';
  const notes = { search: async (query, options) => {
    log.push(['notes', query, options]);
    return { notes: ['family note'] };
  } };
  const readKnowledge = async () => { log.push(['documents']); return { context: 'approved passage' }; };
  return { log, args: { text, notes, readKnowledge, limit: 8, allowMissingNotes: true } };
}

test('a delayed Family read produces the identical context and audit after the provider joins', async () => {
  const { args } = setup();
  const render = value => [value.memories[0], value.knowledge.context].join('|');
  const select = recall => selectedContext({ recall, before: 'source|', after: '|clock', render });
  const finish = selection => completeContext(selection, '|brain', '|work', '|screen');
  const immediate = select(await readTurnRecall(args));
  const delayed = select(deferredRecall(readTurnRecall(args)));
  const request = finish(delayed);
  assert.equal(request.turnContext, undefined);
  assert.equal(delayed.knowledge, undefined);
  const result = await request.resolveFamilyContext();
  assert.equal(result, finish(immediate).turnContext);
  assert.equal(result, 'source|family note|approved passage|clock|brain|work|screen');
  assert.deepEqual(delayed.knowledge, immediate.knowledge);
});

test('an abandoned read is observed and a failed read cannot supply an empty selection', async () => {
  const pending = deferredRecall(Promise.reject(new Error('private diagnostic')));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(pending, /^Error: Family context is unavailable/);
  await assert.rejects(deferredRecall(Promise.resolve(null)), /unavailable/);
});

test('a failed note read preserves the Family warning and blocks other lanes before document lookup', async () => {
  for (const allowMissingNotes of [false, true]) {
    const { args, log } = setup();
    args.notes.search = async () => { throw new Error('offline'); };
    const actual = await readTurnRecall({ ...args, allowMissingNotes });
    assert.deepEqual(actual, allowMissingNotes ? { memories: null, knowledge: { context: 'approved passage' } } : null);
    assert.equal(log.length, Number(allowMissingNotes));
  }
});

test('sequential turns wait for note recall, personal search keeps its limit, disabled reads stay disabled', async () => {
  const { args, log } = setup();
  const reading = readTurnRecall({ ...args, personalVoice: true, allowMissingNotes: false });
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
