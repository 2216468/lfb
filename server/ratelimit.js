'use strict';
// Token-bucket rate limiting and bandwidth throttling.

const { Transform } = require('node:stream');

class TokenBucket {
  constructor(capacity, refillPerSec, now = Date.now()) {
    this.capacity = capacity;
    this.rate = refillPerSec;
    this.tokens = capacity;
    this.last = now;
  }
  _refill(now) {
    const dt = (now - this.last) / 1000;
    if (dt > 0) { this.tokens = Math.min(this.capacity, this.tokens + dt * this.rate); this.last = now; }
  }
  take(n = 1, now = Date.now()) {
    this._refill(now);
    if (this.tokens >= n) { this.tokens -= n; return true; }
    return false;
  }
  // Milliseconds until n tokens are available (n may exceed capacity for byte buckets).
  waitFor(n, now = Date.now()) {
    this._refill(now);
    if (this.tokens >= n) return 0;
    return Math.ceil(((n - this.tokens) / this.rate) * 1000);
  }
}

// Per-key limiter with a bounded number of tracked keys (oldest evicted), so an
// attacker cycling keys cannot grow memory without bound.
class RateLimiter {
  constructor({ capacity, refillPerSec, maxKeys = 50_000 }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }
  configure({ capacity, refillPerSec }) {
    this.capacity = capacity; this.refillPerSec = refillPerSec;
    this.buckets.clear();
  }
  allow(key, cost = 1, now = Date.now()) {
    let b = this.buckets.get(key);
    if (b) { this.buckets.delete(key); } // re-insert to keep Map in LRU order
    else {
      b = new TokenBucket(this.capacity, this.refillPerSec, now);
      if (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
    }
    this.buckets.set(key, b);
    return b.take(cost, now);
  }
  retryAfterSec(key, cost = 1) {
    const b = this.buckets.get(key);
    return b ? Math.max(1, Math.ceil(b.waitFor(cost) / 1000)) : 1;
  }
}

// Transform stream that paces throughput against a (possibly shared) byte bucket.
// Sharing one bucket per session makes the limit apply across parallel requests.
function throttleStream(bucket) {
  return new Transform({
    transform(chunk, _enc, cb) {
      const send = (offset) => {
        if (offset >= chunk.length) return cb();
        // Send in slices no bigger than a quarter-second of budget for smooth pacing.
        // Never larger than the bucket capacity, or it could never fill up enough.
        const slice = Math.max(1, Math.min(bucket.capacity, Math.max(1024, Math.floor(bucket.rate / 4))));
        const end = Math.min(chunk.length, offset + slice);
        const n = end - offset;
        const wait = bucket.waitFor(n);
        if (wait > 0) return void setTimeout(() => send(offset), Math.min(wait, 1000));
        bucket.tokens -= n;
        this.push(chunk.subarray(offset, end));
        send(end);
      };
      send(0);
    }
  });
}

module.exports = { TokenBucket, RateLimiter, throttleStream };
