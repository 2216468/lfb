'use strict';
// JSON API. Every route except /api/login and /api/ping needs a valid session
// cookie; every state-changing route also needs X-CSRF-Token (checked in app.js
// along with Origin / Sec-Fetch-Site).

const crypto = require('node:crypto');
const { HttpError, sendJson, readJson, str } = require('./util');
const { sessionCookie, UserError, safeEqual, verifyPassword } = require('./auth');
const { validatePattern } = require('./netguard');
const { RateLimiter } = require('./ratelimit');

function httpUrl(v, field) {
  str(v, 2048, field);
  let u;
  try { u = new URL(v); } catch { throw new HttpError(400, `${field} must be a valid URL`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, `${field} must be http(s)`);
  return u.href;
}

function wrapUserError(fn) {
  try { return fn(); } catch (e) { if (e instanceof UserError) throw new HttpError(400, e.message); throw e; }
}

class Api {
  constructor({ config, store, users, sessions, stats, cache, proxy, desktop }) {
    Object.assign(this, { config, store, users, sessions, stats, cache, proxy, desktop });
    const lr = config.security.loginRateLimit;
    this.loginByIp = new RateLimiter({ capacity: lr.capacity, refillPerSec: lr.refillPerMinute / 60 });
    this.loginByUser = new RateLimiter({ capacity: lr.capacity, refillPerSec: lr.refillPerMinute / 60 });
    this.routes = [];
    this._define();
  }

  route(method, pattern, handler, { auth = 'user', csrf = method !== 'GET' } = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_m, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    this.routes.push({ method, re, keys, handler, auth, csrf });
  }

  // ctx: { session, secure, ip, query }
  async handle(req, res, ctx) {
    const path = req.url.split('?')[0];
    let methodMismatch = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      if (r.method !== req.method) { methodMismatch = true; continue; }
      if (r.auth !== 'none') {
        if (!ctx.session) throw new HttpError(401, 'Not signed in');
        if (r.auth === 'admin' && ctx.session.role !== 'admin') throw new HttpError(403, 'Administrator access required');
      }
      if (r.csrf && !safeEqual(String(req.headers['x-csrf-token'] || ''), ctx.session ? ctx.session.csrf : '')) {
        throw new HttpError(403, 'Missing or invalid CSRF token');
      }
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      const result = await r.handler(req, res, { ...ctx, params });
      if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
      return;
    }
    throw new HttpError(methodMismatch ? 405 : 404, methodMismatch ? 'Method not allowed' : 'Unknown API route');
  }

  me(s) {
    const ud = this.store.userData(s.username);
    const rt = this.store.runtime;
    return {
      user: { username: s.username, role: s.role },
      csrf: s.csrf, proxyToken: s.proxyToken, prefs: ud.prefs, demo: this.config.demo === true,
      desktop: this.desktop ? this.desktop.launchUrl(s) : null,
      settings: { searchEngine: rt.searchEngine, destinationMode: rt.destinationMode, allowlist: rt.destinationMode === 'allowlist' ? rt.allowlist : [] },
      session: { expiresIdleMin: this.config.session.idleMinutes }
    };
  }

  _define() {
    const R = this.route.bind(this);
    const L = 500;

    // ---------- auth ----------
    R('GET', '/api/ping', (_q, _r, c) => ({ ok: true, t: Date.now(), auth: !!c.session }), { auth: 'none' });

    R('POST', '/api/login', async (req, res, c) => {
      const body = await readJson(req, 4096);
      const username = typeof body.username === 'string' ? body.username.slice(0, 64) : '';
      if (!this.loginByIp.allow(c.ip) || !this.loginByUser.allow(username.toLowerCase())) {
        this.stats.inc('rateLimited');
        this.stats.event('login_rate_limited', { ip: c.ip, user: username });
        throw new HttpError(429, 'Too many sign-in attempts. Wait a minute and try again.', { 'Retry-After': '60' });
      }
      const user = this.users.authenticate(username, body.password);
      if (!user) {
        this.stats.inc('loginFailures');
        this.stats.event('login_failed', { ip: c.ip, user: username });
        throw new HttpError(401, 'Incorrect username or password');
      }
      if (c.session) this.sessions.destroy(c.session.id); // rotate: never reuse a pre-login session
      const s = this.sessions.create(user, { ip: c.ip, ua: req.headers['user-agent'] });
      this.stats.inc('logins');
      this.stats.event('login', { ip: c.ip, user: user.username });
      sendJson(res, 200, this.me(s), { 'Set-Cookie': sessionCookie(s.id, c.secure, this.config.session.absoluteHours * 3600) });
    }, { auth: 'none', csrf: false });

    R('POST', '/api/logout', (_q, res, c) => {
      this.sessions.destroy(c.session.id);
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', c.secure, 0) });
    });

    R('GET', '/api/me', (_q, _r, c) => this.me(c.session));

    R('PUT', '/api/password', async (req, _r, c) => {
      const b = await readJson(req);
      const u = this.users.get(c.session.username);
      if (!u || !verifyPassword(String(b.current || ''), u.hash)) throw new HttpError(400, 'Current password is incorrect');
      wrapUserError(() => this.users.setPassword(c.session.username, b.next));
      // Sign out every other session of this user.
      for (const s of [...this.sessions.byId.values()]) if (s.username === c.session.username && s.id !== c.session.id) this.sessions.destroy(s.id);
      return { ok: true };
    });

    // ---------- bookmarks / history / prefs ----------
    R('GET', '/api/bookmarks', (_q, _r, c) => ({ bookmarks: this.store.userData(c.session.username).bookmarks }));

    R('POST', '/api/bookmarks', async (req, _r, c) => {
      const b = await readJson(req);
      const url = httpUrl(b.url, 'url');
      const title = str(b.title ?? '', 200, 'title').trim() || new URL(url).hostname;
      const ud = this.store.userData(c.session.username);
      if (ud.bookmarks.some((x) => x.url === url)) throw new HttpError(409, 'Already bookmarked');
      if (ud.bookmarks.length >= L) throw new HttpError(400, `Bookmark limit (${L}) reached`);
      const bm = { id: crypto.randomBytes(6).toString('base64url'), url, title, t: Date.now() };
      ud.bookmarks.push(bm);
      this.store.touchUserData();
      return { bookmark: bm };
    });

    R('DELETE', '/api/bookmarks/:id', (_q, _r, c) => {
      const ud = this.store.userData(c.session.username);
      const before = ud.bookmarks.length;
      ud.bookmarks = ud.bookmarks.filter((x) => x.id !== c.params.id);
      if (ud.bookmarks.length === before) throw new HttpError(404, 'No such bookmark');
      this.store.touchUserData();
      return { ok: true };
    });

    R('GET', '/api/history', (_q, _r, c) => ({ history: this.store.userData(c.session.username).history.slice(0, 100) }));

    R('DELETE', '/api/history', (_q, _r, c) => {
      this.store.userData(c.session.username).history = [];
      this.store.touchUserData();
      return { ok: true };
    });

    R('PUT', '/api/prefs', async (req, _r, c) => {
      const b = await readJson(req);
      const ud = this.store.userData(c.session.username);
      if (b.homepage !== undefined) ud.prefs.homepage = b.homepage === '' ? '' : httpUrl(b.homepage, 'homepage');
      if (b.recordHistory !== undefined) ud.prefs.recordHistory = !!b.recordHistory;
      this.store.touchUserData();
      return { prefs: ud.prefs };
    });

    R('POST', '/api/cookies/clear', (_q, _r, c) => { this.proxy.clearCookies(c.session.id); return { ok: true }; });

    // ---------- admin ----------
    R('GET', '/api/admin/overview', () => ({
      stats: this.stats.snapshot(), cache: this.cache.stats(),
      sessions: this.sessions.byId.size, users: this.users.count(),
      config: {
        tls: this.config.tls.enabled, port: this.config.port, trustProxy: this.config.trustProxy,
        allowedHosts: this.config.allowedHosts, allowedPorts: this.config.security.allowedPorts,
        requestTimeoutMs: this.config.limits.requestTimeoutMs, cacheEnabled: this.config.cache.enabled
      }
    }), { auth: 'admin' });

    R('GET', '/api/admin/events', () => ({ events: [...this.stats.events].reverse() }), { auth: 'admin' });

    R('GET', '/api/admin/users', () => ({ users: this.users.list() }), { auth: 'admin' });

    R('POST', '/api/admin/users', async (req) => {
      const b = await readJson(req);
      wrapUserError(() => this.users.create(b.username, b.password, b.role || 'user'));
      this.stats.event('user_created', { user: b.username });
      return { users: this.users.list() };
    }, { auth: 'admin' });

    R('PATCH', '/api/admin/users/:name', async (req, _r, c) => {
      const b = await readJson(req);
      const name = c.params.name;
      wrapUserError(() => {
        if (b.password !== undefined) this.users.setPassword(name, b.password);
        this.users.update(name, { role: b.role, disabled: b.disabled });
      });
      const u = this.users.get(name);
      if (u.disabled || b.password !== undefined) this.sessions.destroyUser(name);
      else this.sessions.syncRole(name, u.role);
      return { users: this.users.list() };
    }, { auth: 'admin' });

    R('DELETE', '/api/admin/users/:name', (_q, _r, c) => {
      wrapUserError(() => this.users.remove(c.params.name));
      this.sessions.destroyUser(c.params.name);
      delete this.store.userdata.data.byUser[c.params.name];
      this.store.touchUserData();
      this.stats.event('user_deleted', { user: c.params.name });
      return { users: this.users.list() };
    }, { auth: 'admin' });

    R('GET', '/api/admin/sessions', () => ({ sessions: this.sessions.list() }), { auth: 'admin' });

    R('DELETE', '/api/admin/sessions/:ref', (_q, _r, c) => {
      if (!this.sessions.destroyByRef(c.params.ref)) throw new HttpError(404, 'No such session');
      return { sessions: this.sessions.list() };
    }, { auth: 'admin' });

    R('GET', '/api/admin/settings', () => ({ settings: this.store.runtime }), { auth: 'admin' });

    R('PUT', '/api/admin/settings', async (req) => {
      const b = await readJson(req, 256 * 1024);
      const patch = {};
      if (b.destinationMode !== undefined) {
        if (!['allowlist', 'open'].includes(b.destinationMode)) throw new HttpError(400, 'destinationMode must be allowlist or open');
        patch.destinationMode = b.destinationMode;
      }
      for (const key of ['allowlist', 'denylist']) {
        if (b[key] === undefined) continue;
        if (!Array.isArray(b[key]) || b[key].length > 2000) throw new HttpError(400, `${key} must be an array (max 2000)`);
        const list = [...new Set(b[key].map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
        const bad = list.find((p) => !validatePattern(p));
        if (bad) throw new HttpError(400, `Invalid host pattern: ${bad.slice(0, 80)}`);
        patch[key] = list;
      }
      if (b.proxyRateLimit !== undefined) {
        const cap = Number(b.proxyRateLimit.capacity), ref = Number(b.proxyRateLimit.refillPerSecond);
        if (!(cap >= 1 && cap <= 100000) || !(ref > 0 && ref <= 100000)) throw new HttpError(400, 'Rate limit values out of range');
        patch.proxyRateLimit = { capacity: Math.floor(cap), refillPerSecond: ref };
      }
      if (b.bandwidthKBps !== undefined) {
        const bw = Number(b.bandwidthKBps);
        if (!(bw >= 0 && bw <= 10_000_000)) throw new HttpError(400, 'bandwidthKBps out of range');
        patch.bandwidthKBps = Math.floor(bw);
      }
      if (b.searchEngine !== undefined) {
        const se = httpUrl(String(b.searchEngine).replace('%s', 'QUERYPLACEHOLDER'), 'searchEngine');
        if (!se.includes('QUERYPLACEHOLDER')) throw new HttpError(400, 'searchEngine must contain %s');
        patch.searchEngine = String(b.searchEngine);
      }
      const settings = this.store.updateRuntime(patch);
      this.proxy.reconfigure();
      this.stats.event('settings_changed', { keys: Object.keys(patch).join(',') });
      return { settings };
    }, { auth: 'admin' });

    R('POST', '/api/admin/cache/clear', () => { this.cache.clear(); return { cache: this.cache.stats() }; }, { auth: 'admin' });
  }
}

module.exports = { Api };
