'use strict';
// Destination policy and SSRF / DNS-rebinding protection.
//
//   1. Only http/https, no embedded credentials, port must be on the allowed list.
//   2. Host must pass the denylist and (in allowlist mode) the allowlist.
//   3. The host is resolved ONCE; every resolved address must be a public unicast
//      address. The validated address is then PINNED into the socket via a custom
//      `lookup`, so a second DNS answer (rebinding) can never redirect the connection
//      to an internal address. TLS still verifies the certificate against the hostname.
//   4. Redirects are not followed server-side; each hop comes back through the proxy
//      and is validated again.

const dns = require('node:dns');
const net = require('node:net');

class PolicyError extends Error {
  constructor(message, code = 'blocked') { super(message); this.code = code; }
}

// ---------- IP classification ----------

const v4Blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) v4Blocked.addSubnet(a, p, 'ipv4');

const v6Blocked = new net.BlockList();
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['100::', 64], ['64:ff9b:1::', 48], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
]) v6Blocked.addSubnet(a, p, 'ipv6');

// Expand an IPv6 string into 8 16-bit numbers (handles :: and embedded dotted IPv4).
function expandV6(ip) {
  let s = ip.toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  const m = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const o = m[1].split('.').map(Number);
    s = s.slice(0, -m[1].length) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = s.includes('::') ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function embeddedV4(g) {
  return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
}

function isPublicIp(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) return !v4Blocked.check(ip, 'ipv4');
  if (fam === 6) {
    const g = expandV6(ip);
    if (!g) return false;
    // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96):
    // judge by the embedded IPv4 address.
    const zero5 = g.slice(0, 5).every((x) => x === 0);
    if (zero5 && (g[5] === 0xffff || (g[5] === 0 && (g[6] !== 0 || g[7] > 1)))) return isPublicIp(embeddedV4(g));
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIp(embeddedV4(g));
    const norm = g.map((x) => x.toString(16)).join(':');
    return !v6Blocked.check(norm, 'ipv6');
  }
  return false;
}

// ---------- host patterns ----------

function normHost(h) { return String(h || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''); }

function hostMatches(host, pattern) {
  const h = normHost(host);
  const p = normHost(pattern);
  if (!p) return false;
  if (p.startsWith('*.')) { const base = p.slice(2); return h.length > base.length && h.endsWith('.' + base); }
  return h === p;
}

const INTERNAL_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home.arpa', 'corp', 'localdomain'];

function validatePattern(p) {
  return typeof p === 'string' && /^(\*\.)?[a-z0-9.:\-[\]]{1,253}$/i.test(p.trim());
}

// ---------- URL policy ----------

class NetGuard {
  constructor({ security, getRuntime, dnsTtlMs = 30_000, lookup = dns.promises.lookup }) {
    this.security = security;
    this.getRuntime = getRuntime;
    this.dnsTtlMs = dnsTtlMs;
    this.lookupImpl = lookup;
    this.dnsCache = new Map();
  }

  // Synchronous checks: returns a normalised URL object or throws PolicyError.
  checkUrl(raw) {
    let u;
    try { u = raw instanceof URL ? raw : new URL(raw); } catch { throw new PolicyError('Invalid URL', 'invalid'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new PolicyError('Only http and https are supported', 'invalid');
    if (u.username || u.password) throw new PolicyError('URLs with embedded credentials are not allowed', 'invalid');
    const host = normHost(u.hostname);
    if (!host || host.length > 253) throw new PolicyError('Invalid host', 'invalid');
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!this.security.allowedPorts.includes(port)) throw new PolicyError(`Port ${port} is not allowed`);

    const rt = this.getRuntime();
    if ((rt.denylist || []).some((p) => hostMatches(host, p))) throw new PolicyError(`${host} is on the denylist`);
    const isIpLiteral = net.isIP(host) !== 0;
    if (!this.security.allowPrivateNetworks) {
      if (isIpLiteral && !isPublicIp(host)) throw new PolicyError('Private or reserved addresses are not allowed');
      if (!isIpLiteral && INTERNAL_SUFFIXES.some((s) => host === s || host.endsWith('.' + s))) {
        throw new PolicyError('Internal hostnames are not allowed');
      }
    }
    if (rt.destinationMode !== 'open' && !(rt.allowlist || []).some((p) => hostMatches(host, p))) {
      throw new PolicyError(`${host} is not on the approved destination list`, 'not_allowed');
    }
    return u;
  }

  // Resolve and validate every address. Returns [{address, family}].
  async resolve(hostname) {
    const host = normHost(hostname);
    const fam = net.isIP(host);
    if (fam) return [{ address: host, family: fam }];
    const hit = this.dnsCache.get(host);
    if (hit && hit.expires > Date.now()) return hit.addrs;

    let addrs;
    try { addrs = await this.lookupImpl(host, { all: true, verbatim: true }); }
    catch (e) { throw new PolicyError(`DNS lookup failed for ${host} (${e.code || e.message})`, 'dns'); }
    if (!addrs.length) throw new PolicyError(`No addresses for ${host}`, 'dns');
    if (!this.security.allowPrivateNetworks) {
      const bad = addrs.find((a) => !isPublicIp(a.address));
      if (bad) throw new PolicyError(`${host} resolves to a non-public address`, 'blocked');
    }
    if (this.dnsCache.size > 5000) this.dnsCache.clear();
    this.dnsCache.set(host, { addrs, expires: Date.now() + this.dnsTtlMs });
    return addrs;
  }

  // A `lookup` function for http.request that only ever returns pre-validated addresses.
  static pinnedLookup(addrs) {
    return (_hostname, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      const wanted = options && options.family ? addrs.filter((a) => a.family === options.family) : addrs;
      const list = wanted.length ? wanted : addrs;
      if (options && options.all) cb(null, list.map((a) => ({ address: a.address, family: a.family })));
      else cb(null, list[0].address, list[0].family);
    };
  }
}

module.exports = { NetGuard, PolicyError, isPublicIp, hostMatches, normHost, validatePattern, expandV6 };
