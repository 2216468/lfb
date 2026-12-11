'use strict';
// Byte-bounded LRU cache for public, cacheable upstream responses.
// Only responses that are safe to share are stored (see proxy.js: no cookies sent,
// no Set-Cookie received, not `private`/`no-store`, explicit freshness).

class LruCache {
  constructor({ maxBytes, maxEntryBytes }) {
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
    this.bytes = 0;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key, now = Date.now()) {
    const e = this.map.get(key);
    if (!e) { this.misses++; return null; }
    if (e.expires <= now) { this._delete(key, e); this.misses++; return null; }
    this.map.delete(key); this.map.set(key, e); // bump recency
    this.hits++;
    return e;
  }

  set(key, { status, headers, body, ttlSec }, now = Date.now()) {
    const size = body.length + 512;
    if (size > this.maxEntryBytes || size > this.maxBytes || ttlSec <= 0) return false;
    const old = this.map.get(key);
    if (old) this._delete(key, old);
    while (this.bytes + size > this.maxBytes && this.map.size) {
      const [k, v] = this.map.entries().next().value;
      this._delete(k, v);
    }
    this.map.set(key, { status, headers, body, size, expires: now + ttlSec * 1000 });
    this.bytes += size;
    return true;
  }

  _delete(key, e) { this.map.delete(key); this.bytes -= e.size; }
  clear() { this.map.clear(); this.bytes = 0; }
  stats() { return { entries: this.map.size, bytes: this.bytes, maxBytes: this.maxBytes, hits: this.hits, misses: this.misses }; }
}

// Freshness lifetime in seconds from Cache-Control / Expires, or 0 if not shareable.
function sharedTtl(headers, maxTtl, now = Date.now()) {
  const cc = String(headers['cache-control'] || '').toLowerCase();
  if (/\b(no-store|private|no-cache)\b/.test(cc)) return 0;
  if (headers['set-cookie'] || headers['vary'] === '*') return 0;
  let ttl = 0;
  const sm = cc.match(/\bs-maxage=(\d+)/);
  const mm = cc.match(/\bmax-age=(\d+)/);
  if (sm) ttl = Number(sm[1]);
  else if (mm) ttl = Number(mm[1]);
  else if (headers.expires) {
    const t = Date.parse(headers.expires);
    if (!Number.isNaN(t)) ttl = Math.floor((t - now) / 1000);
  }
  return Math.max(0, Math.min(ttl, maxTtl));
}

module.exports = { LruCache, sharedTtl };
