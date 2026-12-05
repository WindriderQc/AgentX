'use strict';

const { mergeReceipt, comparisonRows } = require('../../public/js/chat/playground-comparison');
const row = (records, label) => records.find(r => r.title === label);

test('late voice metrics complete the matching turn after the next text response', () => {
  let receipts = mergeReceipt([], { turnId: 'speech', channel: 'voice', model: 'one', metrics: { firstTextMs: 250 }, settings: { temperature: 0, endSilenceMs: 1000 } });
  receipts = mergeReceipt(receipts, { turnId: 'written', channel: 'text', model: 'two', metrics: { firstTextMs: 120 }, settings: { temperature: 0.2 } });
  receipts = mergeReceipt(receipts, { turnId: 'speech', channel: 'voice', metrics: { firstSignalMs: 1700 } });
  expect(receipts.map(r => [r.turnId, r.sequence])).toEqual([['speech', 1], ['written', 2]]);
  const result = comparisonRows(...receipts);
  expect(row(result, 'End of speech → first estimated reply sound')).toMatchObject({ a: '1.70 s', b: '—', difference: '—' });
  expect(row(result, 'Request → first visible text')).toMatchObject({ a: '250 ms', b: '120 ms', difference: '−130 ms' });
  expect(row(result, 'End of speech silence (ms)')).toMatchObject({ a: '1000', b: '—' });
  expect(row(result, 'Temperature')).toMatchObject({ a: '0', b: '0.2' });
  expect(row(result, 'Served model')).toMatchObject({ a: 'one', b: 'two' });
});

test('typed turns omit voice metrics; absent observations and measured zero are distinct', () => {
  const rows = comparisonRows({ channel: 'text', settings: { useRag: true }, metrics: { tokensOut: 0 } },
    { channel: 'text', settings: { useRag: false }, ragUsed: false, metrics: {} });
  expect(row(rows, 'End of speech → first estimated reply sound')).toBeUndefined();
  expect(row(rows, 'RAG used')).toMatchObject({ a: '—', b: 'Off' });
  expect(row(rows, 'RAG')).toMatchObject({ a: 'On', b: 'Off' });
  expect(row(rows, 'Output tokens')).toMatchObject({ a: '0', b: '—', difference: '—' });
});
