'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prepareTrial, classifyReturn } = require('./voice-cache-trial.cjs');

function fixture(change = {}) {
  const calls = [], receipts = [];
  let claimed = false;
  const services = {
    checkAdmission: async () => true,
    claimOnce: async () => {
      if (claimed) throw new Error('Already claimed');
      claimed = true;
      return { sessionId: 'pilot-' + randomUUID(), turnId: randomUUID() };
    },
    journal: row => receipts.push(row),
    native: async (input, emit) => {
      calls.push(input);
      emit({ journal: { state: 'dispatching', extra: 'fixture' } });
      emit({ metric: { tools: 0, code: '', samePrefix: true, usage: { input_tokens: 100, output_tokens: 8 },
        at: 1000, ...change.metric } });
      emit({ type: 'done', evidence: { authority: 'hermes', status: 'observed', receipts: [], ...change.evidence },
        data: { reply: { text: 'Grand.' }, display: [], written: { status: 'complete' }, ...change.data } });
    }
  };
  return { services, calls, receipts };
}

test('one admitted typed probe, no voice turn or retained content', async () => {
  const { services, calls, receipts } = fixture();
  const result = await prepareTrial(services);
  assert.equal(result.tokensIn, 100);
  assert.deepEqual(Object.keys(result).sort(), ['elapsedMs', 'terminalAt', 'tokensIn', 'tokensOut']);
  assert.equal(calls[0].channel, 'text');
  assert.equal(receipts[0].extra, undefined);
  await assert.rejects(prepareTrial(services), /Already claimed/);
  assert.equal(calls.length, 1);
});

test('denial, missing admission, foreign or incomplete identities never dispatch', async () => {
  const { services, calls } = fixture();
  for (const overrides of [{ checkAdmission: async () => false }, { checkAdmission: async () => undefined },
    { claimOnce: async () => ({ sessionId: randomUUID(), turnId: randomUUID() }) },
    { claimOnce: async () => ({ sessionId: 'pilot-' + randomUUID() }) }]) {
    await assert.rejects(prepareTrial({ ...services, ...overrides }));
  }
  assert.equal(calls.length, 0);
});

test('failed, unverified, altered or tool-using probes are rejected without retry', async () => {
  for (const change of [{ metric: { samePrefix: false } }, { metric: { tools: 1 } }, { metric: { code: 'failure' } },
    { metric: { usage: {} } }, { evidence: { authority: 'other' } }, { evidence: { receipts: [{}] } },
    { data: { written: { status: 'partial' } } }, { data: { reply: { text: 'incorrect' } } },
    { data: { display: [{}] } }]) {
    const { services, calls } = fixture(change);
    await assert.rejects(prepareTrial(services));
    assert.equal(calls.length, 1);
  }
});

test('the shared prefix alone does not prove reuse or explain a full read', () => {
  const reading = { common: 900, discarded: [901, 1200], restored: null, forced: true };
  assert.equal(classifyReturn(reading), 'checkpoint_too_late');
  for (const discarded of [[], [800, 1200], [900], [null]]) {
    assert.equal(classifyReturn({ ...reading, discarded }), 'full_read');
  }
  assert.equal(classifyReturn({ ...reading, forced: false, restored: 900 }), 'restored');
  assert.equal(classifyReturn({ ...reading, forced: false, restored: 901 }), 'unknown');
  assert.equal(classifyReturn({ ...reading, restored: 500 }), 'unknown');
  assert.equal(classifyReturn({}), 'unknown');
});
