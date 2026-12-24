const assert = require('node:assert/strict');
const TtlLruCache = require('../src/TtlLruCache');

let time = 0;
const cache = new TtlLruCache({ capacity: 2, ttlMs: 100, now: () => time });
cache.set('a', 1);
cache.set('b', 2);
assert.equal(cache.get('a'), 1);
cache.set('c', 3);
assert.equal(cache.get('b'), undefined);
assert.equal(cache.get('a'), 1);
time = 100;
assert.equal(cache.get('a'), undefined);
