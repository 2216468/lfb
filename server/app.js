'use strict';
// Wires the components together and implements the top-level request handler:
// Host validation, security headers, routing, CSRF/Origin checks, error handling.

const crypto = require('node:crypto');
const path = require('node:path');
const { Store } = require('./store');
const { Users, Sessions, parseCookies, cookieName } = require('./auth');
const { NetGuard } = require('./netguard');
const { LruCache } = require('./cache');
const { Stats } = require('./stats');
const { Proxy } = require('./proxy');
const { Api } = require('./api');
const { Desktop } = require('./desktop');
const { StaticFiles } = require('./static');
const { HttpError, sendJson, clientIp, isSecure } = require('./util');

const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

function createApp(config, { log = console } = {}) {
  const store = new Store(config.dataDir, config.runtime);
  const users = new Users(store);
  const sessions = new Sessions(config.session);
  const stats = new Stats();
  const cache = new LruCache(config.cache);
  const guard = new NetGuard({ security: config.security, getRuntime: () => store.runtime });
  const proxy = new Proxy({ config, store, sessions, guard, stats, cache });
  const desktop = new Desktop({ config, sessions, stats });
  const api = new Api({ config, store, users, sessions, stats, cache, proxy, desktop });
  const files = new StaticFiles(path.join(__dirname, '..', 'public'));

  let bootstrapPassword = null;
  if (users.count() === 0) {
    bootstrapPassword = process.env.LFB_ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
    users.create('admin', bootstrapPassword, 'admin');
    store.users.flush();
  }

  const allowedHosts = new Set(config.allowedHosts.map((h) => h.toLowerCase()));

  function hostAllowed(hostHeader) {
    if (!hostHeader) return false;
    if (allowedHosts.has('*')) return true;
    const h = hostHeader.toLowerCase();
    const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
    return allowedHosts.has(name);
  }

  function baseHeaders(res, secure) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  function sameOriginRequest(req, appOrigin) {
    const origin = req.headers.origin;
    if (origin && origin !== appOrigin) return false;
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    return true;
  }

  function sessionOf(req, secure) {
    return sessions.get(parseCookies(req.headers.cookie)[cookieName(secure)]);
  }

  async function handler(req, res) {
    const secure = isSecure(req, config.trustProxy);
    try {
      // Liveness probe for Docker/systemd/monitoring: answered before the Host check
      // so probes on 127.0.0.1 work; it reveals nothing but uptime.
      if (req.url === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        return sendJson(res, 200, { ok: true, uptime: Math.floor(process.uptime()) });
      }
      if (!hostAllowed(req.headers.host)) {
        // Unknown Host header: likely DNS rebinding or a misconfigured domain.
        res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Misdirected request: this host name is not configured (see allowedHosts in config.json).\n');
      }
      const appOrigin = `${secure ? 'https' : 'http'}://${req.headers.host}`;
      const ip = clientIp(req, config.trustProxy);
      const url = req.url;

      if (url.startsWith('/p/')) {
        if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        return await proxy.handle(req, res, { appOrigin, ip });
      }

      baseHeaders(res, secure);
      const pathname = url.split('?')[0];

      if (pathname.startsWith('/api/')) {
        const session = sessionOf(req, secure);
        if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOriginRequest(req, appOrigin)) {
          throw new HttpError(403, 'Cross-origin request rejected');
        }
        return await api.handle(req, res, { session, secure, ip });
      }

      if (Desktop.matches(pathname)) return desktop.handleHttp(req, res, sessionOf(req, secure), pathname);

      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');

      const page = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': APP_CSP };
      if (pathname === '/' || pathname === '/index.html') return files.serve(req, res, 'index.html', { headers: page });
      if (pathname === '/admin' || pathname === '/admin/') return files.serve(req, res, 'admin.html', { headers: page });
      if (pathname === '/favicon.ico' || pathname === '/favicon.svg') return files.serve(req, res, 'favicon.svg', { headers: { 'Cache-Control': 'public, max-age=86400' } });
      const sm = /^\/static\/([\w.-]+)$/.exec(pathname);
      if (sm && !sm[1].endsWith('.html') && files.serve(req, res, sm[1], { immutable: true })) return;
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log.error('[lfb] unhandled error:', e);
      if (res.headersSent) { res.destroy(); return; }
      const headers = e instanceof HttpError && e.extra ? e.extra : {};
      sendJson(res, status, { error: status === 500 ? 'Internal server error' : e.message }, headers);
    }
  }

  // WebSocket upgrades. Only the remote desktop uses them; everything else is refused.
  function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    try {
      if (!hostAllowed(req.headers.host)) return refuse(421, 'Misdirected Request');
      const secure = isSecure(req, config.trustProxy);
      const appOrigin = `${secure ? 'https' : 'http'}://${req.headers.host}`;
      if (!Desktop.matches(req.url.split('?')[0]) || !desktop.enabled) return refuse(404, 'Not Found');
      // Browsers always send Origin on WebSockets: insist it is this app, so another
      // site cannot open the desktop with the user's cookie.
      if (req.headers.origin !== appOrigin) {
        stats.event('blocked', { reason: 'desktop websocket from foreign origin', url: String(req.headers.origin || '').slice(0, 200) });
        return refuse(403, 'Forbidden');
      }
      const session = sessionOf(req, secure);
      if (!desktop.allowed(session)) return refuse(403, 'Forbidden');
      desktop.handleUpgrade(req, socket, head, session);
    } catch (e) {
      log.error('[lfb] upgrade error:', e);
      socket.destroy();
    }
  }

  function close() {
    desktop.close();
    sessions.close();
    proxy.close();
    store.flushAll();
  }

  return { handler, upgrade, close, store, users, sessions, stats, cache, guard, proxy, desktop, bootstrapPassword };
}

module.exports = { createApp };
