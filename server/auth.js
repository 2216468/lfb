'use strict';
// Authentication: scrypt password hashes, server-side sessions, cookies, CSRF.
//
// Session model
//   - Session id: 256-bit random, sent only in an HttpOnly, SameSite=Strict cookie
//     (prefixed __Host- when served over HTTPS so it cannot be scoped to subdomains).
//   - CSRF token: separate random value returned by /api/me; every state-changing
//     /api request must echo it in X-CSRF-Token (plus an Origin check in app.js).
//   - Proxy token: separate random value embedded in /p/<token>/... URLs. Proxied pages
//     run in an opaque-origin sandbox and cannot send the Strict cookie, so the proxy
//     authenticates with this token; it grants proxy access only, never /api.
//   - Idle and absolute expiry; sessions are swept periodically.

const crypto = require('node:crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const USERNAME_RE = /^[a-zA-Z0-9_.-]{2,32}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(expected, actual);
}

// A real-looking hash to verify against when the user does not exist, so login
// timing does not reveal which usernames are valid.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters';
  if (pw.length > 256) return 'Password is too long';
  return null;
}

const token = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

class Users {
  constructor(store) { this.doc = store.users; }

  get map() { return this.doc.data.users; }
  count() { return Object.keys(this.map).length; }
  get(username) { return Object.hasOwn(this.map, username) ? this.map[username] : null; }

  list() {
    return Object.entries(this.map).map(([username, u]) => ({
      username, role: u.role, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null, disabled: !!u.disabled
    }));
  }

  create(username, password, role = 'user') {
    if (!USERNAME_RE.test(username || '')) throw new UserError('Username must be 2-32 characters: letters, digits, _ . -');
    if (this.get(username)) throw new UserError('User already exists');
    const pwErr = validatePassword(password);
    if (pwErr) throw new UserError(pwErr);
    if (!['admin', 'user'].includes(role)) throw new UserError('Role must be admin or user');
    this.map[username] = { hash: hashPassword(password), role, createdAt: new Date().toISOString() };
    this.doc.save();
    return this.map[username];
  }

  setPassword(username, password) {
    const u = this.get(username);
    if (!u) throw new UserError('No such user');
    const pwErr = validatePassword(password);
    if (pwErr) throw new UserError(pwErr);
    u.hash = hashPassword(password);
    this.doc.save();
  }

  update(username, { role, disabled }) {
    const u = this.get(username);
    if (!u) throw new UserError('No such user');
    if (role !== undefined) {
      if (!['admin', 'user'].includes(role)) throw new UserError('Role must be admin or user');
      if (u.role === 'admin' && role !== 'admin' && this.adminCount() <= 1) throw new UserError('Cannot demote the last admin');
      u.role = role;
    }
    if (disabled !== undefined) {
      if (disabled && u.role === 'admin' && this.adminCount() <= 1) throw new UserError('Cannot disable the last admin');
      u.disabled = !!disabled;
    }
    this.doc.save();
  }

  remove(username) {
    const u = this.get(username);
    if (!u) throw new UserError('No such user');
    if (u.role === 'admin' && this.adminCount() <= 1) throw new UserError('Cannot delete the last admin');
    delete this.map[username];
    this.doc.save();
  }

  adminCount() { return Object.values(this.map).filter((u) => u.role === 'admin' && !u.disabled).length; }

  authenticate(username, password) {
    const u = typeof username === 'string' ? this.get(username) : null;
    const ok = verifyPassword(typeof password === 'string' ? password : '', u ? u.hash : DUMMY_HASH);
    if (!u || !ok || u.disabled) return null;
    u.lastLoginAt = new Date().toISOString();
    this.doc.save();
    return { username, role: u.role };
  }
}

class UserError extends Error {}

class Sessions {
  constructor({ idleMinutes, absoluteHours, maxPerUser }) {
    this.idleMs = idleMinutes * 60_000;
    this.absMs = absoluteHours * 3_600_000;
    this.maxPerUser = maxPerUser;
    this.byId = new Map();
    this.byProxyToken = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  create(user, meta = {}) {
    // Enforce per-user session cap by evicting that user's oldest session.
    const mine = [...this.byId.values()].filter((s) => s.username === user.username)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (mine.length >= this.maxPerUser) this.destroy(mine.shift().id);

    const now = Date.now();
    const s = {
      id: token(32), csrf: token(24), proxyToken: token(18),
      username: user.username, role: user.role,
      createdAt: now, lastSeen: now, ip: meta.ip || '', ua: (meta.ua || '').slice(0, 160),
      requests: 0, bytes: 0
    };
    this.byId.set(s.id, s);
    this.byProxyToken.set(s.proxyToken, s);
    return s;
  }

  _live(s) {
    if (!s) return null;
    const now = Date.now();
    if (now - s.lastSeen > this.idleMs || now - s.createdAt > this.absMs) { this.destroy(s.id); return null; }
    s.lastSeen = now;
    return s;
  }

  get(id) { return typeof id === 'string' ? this._live(this.byId.get(id)) : null; }
  getByProxyToken(t) { return typeof t === 'string' ? this._live(this.byProxyToken.get(t)) : null; }

  destroy(id) {
    const s = this.byId.get(id);
    if (!s) return false;
    this.byId.delete(id);
    this.byProxyToken.delete(s.proxyToken);
    if (this.onDestroy) this.onDestroy(s);
    return true;
  }

  destroyUser(username) {
    for (const s of [...this.byId.values()]) if (s.username === username) this.destroy(s.id);
  }

  syncRole(username, role) { for (const s of this.byId.values()) if (s.username === username) s.role = role; }

  sweep() { for (const s of [...this.byId.values()]) this._live(s); }

  list() {
    return [...this.byId.values()].map((s) => ({
      // Never expose the real session id; a short hash identifies it for revocation.
      ref: crypto.createHash('sha256').update(s.id).digest('hex').slice(0, 16),
      username: s.username, role: s.role, ip: s.ip, ua: s.ua,
      createdAt: new Date(s.createdAt).toISOString(), lastSeen: new Date(s.lastSeen).toISOString(),
      requests: s.requests, bytes: s.bytes
    }));
  }

  destroyByRef(ref) {
    for (const s of this.byId.values()) {
      if (crypto.createHash('sha256').update(s.id).digest('hex').slice(0, 16) === ref) return this.destroy(s.id);
    }
    return false;
  }

  close() { clearInterval(this.sweeper); }
}

function cookieName(secure) { return secure ? '__Host-lfb_sid' : 'lfb_sid'; }

function sessionCookie(id, secure, maxAgeSec) {
  const parts = [`${cookieName(secure)}=${id}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) parts.push('Secure');
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  return parts.join('; ');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

module.exports = {
  hashPassword, verifyPassword, validatePassword, Users, UserError, Sessions,
  sessionCookie, cookieName, parseCookies, safeEqual, token
};
