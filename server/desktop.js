'use strict';
// Remote desktop gateway. Forwards /desktop/* (pages and the WebSocket) to a
// noVNC/websockify service, normally the one Dockerfile.desktop runs on 127.0.0.1:6080,
// but only for signed-in users who are allowed to use it.
//
// The desktop service has no password of its own, so this gateway is its only lock:
// - every request needs a live LFB session cookie (SameSite=Strict);
// - WebSocket upgrades must also come from the LFB origin (blocks cross-site hijacking);
// - the LFB cookie is never forwarded to the desktop service;
// - open connections are closed when the session ends, is revoked, or loses access.

const http = require('node:http');
const net = require('node:net');

const PREFIX = '/desktop';
const LAUNCH = PREFIX + '/vnc.html?autoconnect=true&resize=remote&reconnect=true&path=desktop/websockify';
const PASS_REQUEST = ['accept', 'accept-encoding', 'accept-language', 'if-none-match', 'if-modified-since', 'user-agent'];
const PASS_UPGRADE = ['upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions', 'user-agent'];
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'set-cookie', 'x-frame-options', 'content-security-policy']);

class Desktop {
  constructor({ config, sessions, stats, checkIntervalMs = 15_000 }) {
    const d = config.desktop || {};
    this.target = d.url ? new URL(d.url) : null;
    this.access = d.access === 'all' ? 'all' : 'admin';
    this.sessions = sessions;
    this.stats = stats;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    this.open = new Map();   // session id -> Set of client sockets
    this.checker = setInterval(() => this.recheck(), checkIntervalMs);
    this.checker.unref();
    const prev = sessions.onDestroy;
    sessions.onDestroy = (s) => { if (prev) prev(s); this.closeFor(s.id); };
  }

  get enabled() { return this.target !== null; }
  static matches(pathname) { return pathname === PREFIX || pathname.startsWith(PREFIX + '/'); }
  allowed(session) { return !!session && this.enabled && (this.access === 'all' || session.role === 'admin'); }
  launchUrl(session) { return this.allowed(session) ? LAUNCH : null; }

  _target(reqUrl) {
    const rest = reqUrl.slice(PREFIX.length) || '/';
    return { hostname: this.target.hostname, port: Number(this.target.port) || 80, path: rest.startsWith('/') ? rest : '/' + rest };
  }

  // ---------- pages and assets ----------
  handleHttp(req, res, session, pathname) {
    const page = (status, text, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(text + '\n');
    };
    if (!this.enabled) return page(404, 'Remote desktop is not set up on this server.');
    if (!session) return page(302, 'Sign in first.', { Location: '/' });
    if (!this.allowed(session)) return page(403, 'Your account does not have access to the remote desktop. Ask an admin.');
    if (req.method !== 'GET' && req.method !== 'HEAD') return page(405, 'Method not allowed');
    if (pathname === PREFIX || pathname === PREFIX + '/') return page(302, 'Opening desktop…', { Location: LAUNCH });

    const t = this._target(req.url);
    const headers = { host: this.target.host };
    for (const k of PASS_REQUEST) if (req.headers[k]) headers[k] = req.headers[k];
    const up = http.request({ ...t, method: req.method, headers, agent: this.agent, timeout: 10_000 }, (ur) => {
      const out = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!DROP_RESPONSE.has(k)) out[k] = v;
      out['x-frame-options'] = 'SAMEORIGIN';
      out['content-security-policy'] = "frame-ancestors 'self'; object-src 'none'; base-uri 'self'";
      res.writeHead(ur.statusCode, out);
      ur.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => {
      if (!res.headersSent) page(502, 'The remote desktop is not running right now. Try again in a minute.');
      else res.destroy();
    });
    req.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.end();
  }

  // ---------- WebSocket (the live screen) ----------
  // Called after app.js has checked the Host, Origin and session.
  handleUpgrade(req, socket, head, session) {
    const t = this._target(req.url);
    const lines = [`GET ${t.path} HTTP/1.1`, `Host: ${this.target.host}`, 'Connection: Upgrade'];
    for (const k of PASS_UPGRADE) if (req.headers[k]) lines.push(`${k}: ${req.headers[k]}`);
    const up = net.connect({ host: t.hostname, port: t.port });
    up.setNoDelay(true);
    socket.setNoDelay(true);
    up.setTimeout(10_000, () => up.destroy());
    up.once('connect', () => {
      up.setTimeout(0);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const done = () => { up.destroy(); socket.destroy(); this._forget(session.id, socket); };
    up.on('error', () => {
      if (!up.bytesRead && socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      done();
    });
    up.on('close', done);
    socket.on('error', done);
    socket.on('close', done);

    let set = this.open.get(session.id);
    if (!set) this.open.set(session.id, (set = new Set()));
    set.add(socket);
    socket.lfbSessionId = session.id;
    this.stats.event('desktop_connect', { user: session.username });
  }

  _forget(sid, socket) {
    const set = this.open.get(sid);
    if (!set) return;
    set.delete(socket);
    if (!set.size) this.open.delete(sid);
  }

  closeFor(sid) {
    const set = this.open.get(sid);
    if (!set) return;
    for (const s of set) s.destroy();
    this.open.delete(sid);
  }

  // Keeps sessions with an open desktop alive (a live screen is activity), and closes
  // connections whose session expired or whose user lost access.
  recheck() {
    for (const sid of [...this.open.keys()]) {
      if (!this.allowed(this.sessions.get(sid))) this.closeFor(sid);
    }
  }

  close() {
    clearInterval(this.checker);
    for (const sid of [...this.open.keys()]) this.closeFor(sid);
    this.agent.destroy();
  }
}

module.exports = { Desktop, LAUNCH };
