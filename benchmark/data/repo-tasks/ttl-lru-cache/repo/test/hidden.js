const assert = require('node:assert/strict');
const TtlLruCache = require('../src/TtlLruCache');

function setup(capacity = 2, ttlMs = 100) {
  const clock = { time: 0 };
  return { clock, cache: new TtlLruCache({ capacity, ttlMs, now: () => clock.time }) };
}

{ // Reading refreshes recency, never expiry.
  const { clock, cache } = setup();
  cache.set('a', 1);
  clock.time = 60;
  assert.equal(cache.get('a'), 1);
  clock.time = 99;
  assert.equal(cache.get('a'), 1);
  clock.time = 100;
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.size, 0);
}
{ // Rewriting a key refreshes both and never evicts another key.
  const { clock, cache } = setup();
  cache.set('a', 1);
  cache.set('b', 2);
  clock.time = 50;
  cache.set('a', 10);
  assert.equal(cache.size, 2);
  assert.equal(cache.has('b'), true);
  cache.set('c', 3);
  assert.equal(cache.has('b'), false);
  clock.time = 149;
  assert.equal(cache.get('a'), 10);
}
{ // has() leaves recency unchanged.
  const { cache } = setup();
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.has('a'), true);
  cache.set('c', 3);
  assert.equal(cache.has('a'), false);
  assert.equal(cache.has('b'), true);
}
{ // An expired entry leaves before any live one, whatever its recency.
  const { clock, cache } = setup();
  cache.set('old', 1);
  clock.time = 50;
  cache.set('live', 2);
  assert.equal(cache.get('old'), 1);
  clock.time = 100;
  cache.set('new', 3);
  assert.equal(cache.get('live'), 2);
  assert.equal(cache.get('new'), 3);
  assert.equal(cache.size, 2);
}
{ // Undefined and falsy values are real values.
  const { cache } = setup(3);
  cache.set('u', undefined);
  cache.set(0, 0);
  assert.equal(cache.has('u'), true);
  assert.equal(cache.get(0), 0);
  assert.equal(cache.has('0'), false);
  assert.equal(cache.size, 2);
}
for (const value of [0, -1, 1.5, NaN, '2', undefined]) {
  assert.throws(() => new TtlLruCache({ capacity: value, ttlMs: 10 }), RangeError);
  assert.throws(() => new TtlLruCache({ capacity: 2, ttlMs: value }), RangeError);
}
