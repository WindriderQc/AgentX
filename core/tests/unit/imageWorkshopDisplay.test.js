'use strict';
const display = require('../../public/js/image-workshop-display');
const { candidates } = require('../../src/services/images/workers');
const { qualified } = require('../../src/services/images/sizes');

test('the workshop follows profile eligibility and selection order, including an empty pool', () => {
  const a = { id: 'one', label: 'First', profiles: ['quick'] }, b = { id: 'two', label: 'Second' };
  const view = { worker: a, workers: [a, b] };
  for (const profile of ['quick', 'quality']) {
    expect(display.eligible(view, profile)).toEqual(candidates(view, profile).map(c => c.worker));
  }
  expect(display.candidates(view, 'quick')).toBe('First → Second');
  expect(display.candidates(view, 'quality')).toBe('Second');
  expect(display.eligible({ worker: b }, 'quality')).toEqual([b]);
  expect(display.eligible({ ...view, workers: [] }, 'quick')).toEqual([]);
  expect(display.eligible(undefined, 'quick')).toEqual([]);
});

test('the menu keeps exact pixels, then publisher ratio, then the first option', () => {
  const choices = [{ value: '768,768', ratio: '1:1' }, { value: '2752,1536', ratio: '16:9' }];
  expect(display.choose(choices, '768,768', '16:9')).toBe(choices[0]);
  expect(display.choose(choices, '1024,576', display.ratio(1024, 576))).toBe(choices[1]);
  expect(display.choose(choices, '1280,768', '5:3')).toBe(choices[0]);
  expect(display.choose([], '1024,1024', '1:1')).toBeUndefined();
});

test('new generic sizes and restored drafts stay within the Core envelope', () => {
  for (const recipe of [{ family: 'klein', maxEdge: 2048, maxPixels: 1048576 }, { family: 'qwen21', maxEdge: 2752, maxPixels: 4300800 }]) {
    for (const [w, h] of [[768, 768], [1024, 576], [256, 32], [1025, 256], [2752, 1536], [2816, 256], [2400, 1792], [2048, 2048]]) {
      expect(display.fits(recipe, w, h)).toBe(qualified(recipe, w, h));
    }
  }
});

test('the creation default uses only qualified dimensions and keeps the ordinary presets available', () => {
  const general = { id: 'general', maxPixels: 4300800, maxEdge: 2752, sizes: [
    { width: 2048, height: 2048, ratio: '1:1' }, { width: 2400, height: 1792, ratio: '4:3' }] };
  const creation = { id: 'new', creationOnly: true, maxPixels: 4194304, maxEdge: 2048,
    qualifiedSizes: [{ width: 1024, height: 1024 }, { width: 2048, height: 2048 }] };
  const defaults = references => display.defaultFormats(general, creation, [], undefined, references);
  const ids = choices => Object.fromEntries(choices.map(s => [s.value, s.profile]));
  expect(ids(defaults(0))).toEqual({ '1024,1024': 'new', '2048,2048': 'new', '2400,1792': 'general' });
  for (const count of [1, 2]) expect(ids(defaults(count))).toEqual({
    '1024,1024': 'general', '2048,2048': 'general', '2400,1792': 'general' });
  expect(display.fits(creation, 768, 768)).toBe(false);
  expect(display.fits(creation, 1024, 1024)).toBe(true);
  expect(display.formats({ ...creation, qualifiedSizes: undefined }, [{ width: 1024, height: 1024 }])).toEqual([]);
  expect(ids(display.formats(creation, general.sizes))).toEqual({ '1024,1024': 'new', '2048,2048': 'new' });
});

test('old receipts keep only recorded totals and do not acquire worker measurements', () => {
  expect(display.receipt({ timings: { totalMs: 89500 } })).toEqual([['Execution total', '1 min 29.5 s']]);
  expect(display.receipt({ timings: { waitMs: -1 }, resources: { status: 'stale', executionMs: 2345 } })).toEqual([]);
});
test('reported times remain separate and shared memory is identified', () => {
  const rows = Object.fromEntries(display.receipt({ timings: { totalMs: 89500, waitMs: 0, phasesMs: { restoring: 47100, reserving: 18 } },
    resources: { status: 'recorded', attribution: 'shared-child', child: { startupMs: 2000 }, executionMs: 12340,
      ram: { status: 'measured', peakKiB: 4096 }, vram: { status: 'invalid', observedMaxMiB: 0 } } }));
  expect(rows).toMatchObject({ 'Execution total': '1 min 29.5 s', 'Before execution': '0 s', Restoration: '47.1 s',
    Preparation: '18 ms', 'Process startup': '2 s', 'Worker job': '12.3 s', 'Worker process': 'Shared across jobs',
    'Process peak RAM': '4 MiB', 'Process VRAM, sampled lower bound': 'Unavailable' });
  expect(rows.Computation).toBeUndefined();
});
test('recent ranges require three other completed receipts with matching worker, profile and actual dimensions', () => {
  const op = { id: 'self', worker: 'a', profile: 'b', artifact: { width: 768, height: 768 }, state: 'completed', runtimeRestored: true, timings: { totalMs: 109000 } };
  const other = { ...op, id: 'other' };
  const history = [op, { ...other, worker: 'different' }, { ...other, profile: 'different' }, { ...other, artifact: { width: 1024, height: 768 } },
    { ...other, runtimeRestored: false }, { ...other, state: 'unknown' }, { ...other, id: 'one', timings: { totalMs: 1000 } }, { ...other, id: 'two', timings: { totalMs: 2000 } }];
  expect(display.receipt(op, history)).toHaveLength(1);
  history.push({ ...other, id: 'three', timings: { totalMs: 3000 } });
  expect(display.receipt(op, history).at(-1)).toEqual([expect.stringContaining('(3)'), '1 s – 3 s']);
});
