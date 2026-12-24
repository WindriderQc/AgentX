// Bounded cache. The clock is injected so expiry can be tested.
class TtlLruCache {
  constructor({ capacity, ttlMs, now = Date.now }) {
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry || this.now() - entry.storedAt > this.ttlMs) return undefined;
    entry.storedAt = this.now();
    return entry.value;
  }

  set(key, value) {
    if (this.entries.size >= this.capacity) {
      this.entries.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, { value, storedAt: this.now() });
  }
}

module.exports = TtlLruCache;
