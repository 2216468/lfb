'use strict';
// In-process counters and a bounded event log for the admin dashboard.

class Stats {
  constructor({ maxEvents = 300 } = {}) {
    this.startedAt = Date.now();
    this.maxEvents = maxEvents;
    this.events = [];
    this.c = {
      proxyRequests: 0, proxyErrors: 0, blocked: 0, rateLimited: 0,
      bytesOut: 0, bytesIn: 0, cacheHits: 0, logins: 0, loginFailures: 0, active: 0
    };
    this.latency = []; // recent upstream time-to-headers samples (ms)
  }
  inc(k, n = 1) { this.c[k] += n; }
  recordLatency(ms) { this.latency.push(ms); if (this.latency.length > 500) this.latency.shift(); }

  event(type, detail) {
    this.events.push({ t: new Date().toISOString(), type, ...detail });
    if (this.events.length > this.maxEvents) this.events.shift();
  }

  snapshot() {
    const sorted = [...this.latency].sort((a, b) => a - b);
    const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    return {
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      counters: { ...this.c },
      latencyMs: { p50: pct(0.5), p95: pct(0.95), samples: sorted.length },
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external },
      cpuSec: { user: +(cpu.user / 1e6).toFixed(2), system: +(cpu.system / 1e6).toFixed(2) },
      node: process.version, pid: process.pid
    };
  }
}

module.exports = { Stats };
