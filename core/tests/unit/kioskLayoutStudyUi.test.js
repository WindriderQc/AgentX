'use strict';

const { compare } = require('../browser/fixtures/kioskLayoutStudy.cjs');

const sample = (width, vh = 60, y = 375) => ({
  x: 58, y, width: width - 400, height: 10.8 * vh, avatarLeft: width - 300,
  listTop: 240, listBottom: 1080, horizontalOverflow: 0, headingFits: true,
  readingFits: true, listRetained: true, toolbarFits: true, closeVisible: true, inputEditable: true
});

function measure(change = () => ({})) {
  return jest.fn(async (width, vh) => {
    const baseline = sample(width);
    return { baseline, candidate: { ...sample(width, vh), ...change(width, vh) }, restored: baseline };
  });
}

test('selects the best safe height and evaluates only that finalist on the narrow holdout', async () => {
  const read = measure();
  const report = await compare(read);
  expect(report.exploration.map(row => row.eligible)).toEqual([true, true, false]);
  expect(report.decision).toEqual({ action: 'review', heightVh: 64 });
  expect(report.budget.used).toBe(report.budget.limit);
  expect(read).toHaveBeenCalledTimes(7);
  expect(read.mock.calls.filter(([w]) => w === 1280)).toEqual([[1280, 64]]);
});

test('a holdout regression keeps the incumbent without trying a second candidate', async () => {
  const read = measure(width => width === 1280 ? { y: 418 } : {});
  const report = await compare(read);
  expect(report.validation.rejectedBy).toContain('viewport');
  expect(report.decision).toEqual({ action: 'retain', reason: 'validation' });
  expect(read.mock.calls.at(-1)).toEqual([1280, 64]);
  expect(read).toHaveBeenCalledTimes(7);
});

test.each([
  ['reading', { readingFits: false }], ['reading', { listRetained: false }],
  ['avatar', { avatarLeft: 1578 }], ['board', { listBottom: 1020 }],
  ['viewport', { horizontalOverflow: 1 }], ['controls', { inputEditable: false }],
  ['controls', { closeVisible: false }], ['controls', { toolbarFits: false }],
  ['controls', { headingFits: false }], ['width', { width: 1400 }]
])('one failed %s check vetoes a gain on the other display', async (reason, change) => {
  const report = await compare(measure(width => width === 1920 ? change : {}));
  expect(report.exploration[0].samples[0].rejectedBy).toContain(reason);
  expect(report.decision).toEqual({ action: 'retain', reason: 'exploration' });
  expect(report.validation).toBeNull();
  expect(report.budget.used).toBe(6);
});

test('incomplete readings and a failed restoration invalidate the study', async () => {
  await expect(compare(measure(() => ({ height: NaN })))).rejects.toThrow();
  const baseline = sample(1920);
  await expect(compare(async () => ({ baseline, candidate: sample(1920, 62), restored: sample(1920, 62) })))
    .rejects.toThrow(/restore/i);
});
