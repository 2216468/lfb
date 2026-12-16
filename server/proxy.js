'use strict';
// The proxy request pipeline:
//   token → session → rate limit → URL policy → DNS resolve + validate → pinned,
//   pooled upstream request → (rewrite HTML/CSS | cache | stream) → throttle → client.

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { Transform, pipeline } = require('node:stream');
const { NetGuard, PolicyError } = require('./netguard');
const { CookieJar } = require('./cookiejar');
const { RateLimiter, TokenBucket, throttleStream } = require('./ratelimit');
const { sharedTtl } = require('./cache');
const { fromProxyPath, toProxy, rewriteHtml, rewriteCss } = require('./rewrite');
const { isDemoHost, demoFixture } = require('./demo');
const { escapeHtml } = require('./util');

const DROP_REQ = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'origin', 'referer', 'accept-encoding', 'forwarded',
  'via', 'x-real-ip', 'true-client-ip', 'x-csrf-token', 'priority']);
const DROP_REQ_PREFIX = ['x-forwarded-', 'sec-', 'cf-', 'proxy-'];
const PASS_RES = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-disposition',
  'content-range', 'accept-ranges', 'cache-control', 'expires', 'last-modified', 'etag', 'age', 'retry-after',
  'x-content-type-options'];
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

class Proxy {
  constructor({ config, store, sessions, guard, stats, cache }) {
    this.config = config;
    this.store = store;
    this.sessions = sessions;
    this.guard = guard;
    this.stats = stats;
    this.cache = cache;
    const agentOpts = {
      keepAlive: true, keepAliveMsecs: 15_000, maxSockets: config.limits.maxSockets,
      maxFreeSockets: config.limits.maxFreeSockets, scheduling: 'lifo', timeout: 60_000
    };
    this.httpAgent = new http.Agent(agentOpts);
    this.httpsAgent = new https.Agent({ ...agentOpts, minVersion: 'TLSv1.2' });
    this.state = new Map(); // session id -> { jar, bucket }
    sessions.onDestroy = (s) => this.state.delete(s.id);
    this.limiter = new RateLimiter(this._limiterOpts());
  }

  _limiterOpts() {
    const r = this.store.runtime.proxyRateLimit;
    return { capacity: r.capacity, refillPerSec: r.refillPerSecond };
  }
  reconfigure() { this.limiter.configure(this._limiterOpts()); for (const st of this.state.values()) st.bucket = null; }

  _state(s) {
    let st = this.state.get(s.id);
    if (!st) { st = { jar: new CookieJar(), bucket: null }; this.state.set(s.id, st); }
    const kbps = this.store.runtime.bandwidthKBps;
    if (kbps > 0 && (!st.bucket || st.bucket.rate !== kbps * 1024)) {
      st.bucket = new TokenBucket(Math.max(kbps * 1024, 4096), kbps * 1024);
    } else if (!(kbps > 0)) st.bucket = null;
    return st;
  }

  clearCookies(sessionId) { const st = this.state.get(sessionId); if (st) st.jar.clear(); }

  close() { this.httpAgent.destroy(); this.httpsAgent.destroy(); }

  // ctx = { appOrigin, ip }
  async handle(req, res, ctx) {
    const qi = req.url.indexOf('?');
    const path = qi < 0 ? req.url : req.url.slice(0, qi);
    const search = qi < 0 ? '' : req.url.slice(qi);
    const m = /^\/p\/([A-Za-z0-9_-]{8,64})(\/.*)?$/.exec(path);
    if (!m) return this.errorPage(res, ctx, 404, 'Not found', 'Malformed proxy address.', '', { origin: 'client', code: 'bad_path' });

    const s = this.sessions.getByProxyToken(m[1]);
    if (!s) return this.errorPage(res, ctx, 401, 'Session expired', 'Your session has ended. Sign in again from the main window.', '', { origin: 'lfb', code: 'no_session' });
    const prefix = `/p/${m[1]}`;

    if (!ALLOWED_METHODS.has(req.method)) return this.errorPage(res, ctx, 405, 'Method not allowed', `${req.method} is not supported.`, '', { origin: 'client', code: 'method' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
        'Access-Control-Allow-Headers': String(req.headers['access-control-request-headers'] || '').slice(0, 1024) || '*',
        'Access-Control-Max-Age': '600'
      });
      return res.end();
    }

    if (!this.limiter.allow(s.id)) {
      this.stats.inc('rateLimited');
      res.setHeader('Retry-After', String(this.limiter.retryAfterSec(s.id)));
      return this.errorPage(res, ctx, 429, 'Slow down', 'Too many requests in a short time. Try again in a moment.', '', { origin: 'lfb', code: 'rate_limit' });
    }

    const target = fromProxyPath(m[2] || '', search);
    if (!target) return this.errorPage(res, ctx, 400, 'Bad address', 'That address could not be understood.', '', { origin: 'client', code: 'bad_target' });

    // Offline demo mode: *.demo hosts are served from bundled fixtures, never the network.
    if (this.config.demo && isDemoHost(target.hostname)) {
      s.requests++;
      this.stats.inc('proxyRequests');
      const st = this._state(s);
      const dest = String(req.headers['sec-fetch-dest'] || '');
      const isNav = dest === 'iframe' || dest === 'document' || dest === 'frame';
      return this.serveDemo(req, res, { ctx, s, st, target, prefix, isNav });
    }

    let addrs;
    try {
      this.guard.checkUrl(target);
      addrs = await this.guard.resolve(target.hostname);
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      this.stats.inc('blocked');
      this.stats.event('blocked', { user: s.username, url: target.href.slice(0, 300), reason: e.message });
      const status = e.code === 'dns' ? 502 : e.code === 'invalid' ? 400 : 403;
      const origin = e.code === 'dns' ? 'upstream' : e.code === 'invalid' ? 'client' : 'lfb';
      return this.errorPage(res, ctx, status, status === 403 ? 'Destination blocked' : 'Cannot reach site', e.message, target.href, { origin, code: e.code });
    }

    s.requests++;
    this.stats.inc('proxyRequests');
    const st = this._state(s);
    await this.forward(req, res, { ctx, s, st, target, addrs, prefix });
  }

  forward(req, res, { ctx, s, st, target, addrs, prefix }) {
    return new Promise((resolve) => {
      const L = this.config.limits;
      const isHttps = target.protocol === 'https:';
      const hostname = target.hostname.replace(/^\[|\]$/g, '');
      const cookieHeader = st.jar.header(target);
      const acceptEnc = this._acceptEncoding(req.headers['accept-encoding']);
      const headers = this._upstreamHeaders(req, target, cookieHeader, acceptEnc);
      const dest = String(req.headers['sec-fetch-dest'] || '');
      const isNav = dest === 'iframe' || dest === 'document' || dest === 'frame';

      // ---- cache lookup ----
      const cacheable = this.config.cache.enabled && req.method === 'GET' && !cookieHeader && !req.headers.range;
      const cacheKey = cacheable ? `${target.href}|${acceptEnc}` : null;
      if (cacheKey) {
        const hit = this.cache.get(cacheKey);
        if (hit) {
          this.stats.inc('cacheHits');
          const h = { ...hit.headers, ...this._ourHeaders(ctx), 'X-LFB-Cache': 'HIT' };
          if (hit.headers.etag && req.headers['if-none-match'] === hit.headers.etag) {
            delete h['content-length'];
            res.writeHead(304, h); res.end(); return resolve();
          }
          res.writeHead(hit.status, h);
          this._send(hit.body, res, s, st);
          return resolve();
        }
      }

      const started = Date.now();
      let done = false;
      const finish = () => { if (!done) { done = true; this.stats.c.active--; resolve(); } };
      this.stats.c.active++;

      const upReq = (isHttps ? https : http).request({
        protocol: target.protocol, hostname, port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search, method: req.method, headers,
        agent: isHttps ? this.httpsAgent : this.httpAgent,
        lookup: NetGuard.pinnedLookup(addrs),
        servername: isHttps && !/^[\d.]+$|:/.test(hostname) ? hostname : undefined,
        timeout: L.connectTimeoutMs
      });

      const overall = setTimeout(() => upReq.destroy(Object.assign(new Error('Upstream timed out'), { code: 'ETIMEDOUT' })), L.requestTimeoutMs);
      upReq.on('timeout', () => upReq.destroy(Object.assign(new Error('Upstream timed out'), { code: 'ETIMEDOUT' })));
      res.on('close', () => { if (!res.writableFinished) upReq.destroy(); clearTimeout(overall); finish(); });

      upReq.on('error', (e) => {
        clearTimeout(overall);
        this.stats.inc('proxyErrors');
        if (!res.headersSent) {
          const timeout = e.code === 'ETIMEDOUT' || e.code === 'ESOCKETTIMEDOUT';
          const tls = /CERT|SSL|TLS/i.test(e.code || '') || /certificate/i.test(e.message);
          this.stats.event('upstream_error', { user: s.username, url: target.href.slice(0, 300), reason: e.code || e.message });
          this.errorPage(res, ctx, timeout ? 504 : 502, timeout ? 'Site took too long' : tls ? 'Secure connection failed' : 'Cannot reach site',
            tls ? `The site's TLS certificate could not be verified (${e.code || e.message}).` : `${e.code || e.message}`, target.href,
            { origin: 'upstream', code: e.code || (tls ? 'tls' : timeout ? 'timeout' : 'net') });
        } else res.destroy();
        finish();
      });

      upReq.on('response', (upRes) => {
        this.stats.recordLatency(Date.now() - started);
        upReq.setTimeout(L.requestTimeoutMs);
        clearTimeout(overall);
        try { this._onResponse(req, res, upRes, { ctx, s, st, target, prefix, cacheKey, isNav }); }
        catch (e) { upRes.destroy(); if (!res.headersSent) this.errorPage(res, ctx, 502, 'Proxy error', e.message, '', { origin: 'lfb', code: 'rewrite' }); else res.destroy(); }
        upRes.on('error', () => res.destroy());
      });

      // ---- request body ----
      if (BODY_METHODS.has(req.method)) {
        let size = 0;
        const limiter = new Transform({
          transform: (chunk, _e, cb) => {
            size += chunk.length;
            if (size > L.maxRequestBodyBytes) return cb(Object.assign(new Error('Request body too large'), { code: 'E2BIG' }));
            this.stats.inc('bytesIn', chunk.length);
            cb(null, chunk);
          }
        });
        pipeline(req, limiter, upReq, (err) => {
          if (err && err.code === 'E2BIG' && !res.headersSent) {
            upReq.destroy();
            this.errorPage(res, ctx, 413, 'Upload too large', 'The request body exceeds the configured limit.');
          }
        });
      } else upReq.end();
    });
  }

  _onResponse(req, res, upRes, { ctx, s, st, target, prefix, cacheKey, isNav }) {
    st.jar.setFromHeaders(upRes.headers['set-cookie'], target);
    const status = upRes.statusCode;
    const h = {};
    for (const k of PASS_RES) if (upRes.headers[k] !== undefined) h[k] = upRes.headers[k];

    if (upRes.headers.location) {
      try { h.location = toProxy(prefix, new URL(upRes.headers.location, target)); } catch { /* drop bad Location */ }
    }

    const ct = String(upRes.headers['content-type'] || '').toLowerCase();
    const isHtml = ct.includes('text/html') || ct.includes('application/xhtml');
    const isCss = ct.includes('text/css');
    const enc = String(upRes.headers['content-encoding'] || 'identity').toLowerCase().trim();
    const len = Number(upRes.headers['content-length'] || 0);
    const noBody = req.method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
    const canDecode = enc === 'identity' || Object.hasOwn(DECODERS, enc);
    const rewrite = (isHtml || isCss) && !noBody && canDecode && len <= this.config.limits.maxRewriteBytes;

    if (!rewrite) {
      const shareTtl = cacheKey && status === 200 && !isHtml && !isCss && !noBody ? sharedTtl(upRes.headers, this.config.cache.maxTtlSeconds) : 0;
      res.writeHead(status, { ...h, ...this._ourHeaders(ctx) });
      if (noBody) { upRes.resume(); res.end(); return; }
      if (shareTtl > 0 && (!len || len <= this.config.cache.maxEntryBytes)) {
        const chunks = []; let size = 0; let ok = true;
        upRes.on('data', (c) => { if (!ok) return; size += c.length; if (size > this.config.cache.maxEntryBytes) { ok = false; chunks.length = 0; } else chunks.push(c); });
        upRes.on('end', () => { if (ok) this.cache.set(cacheKey, { status, headers: h, body: Buffer.concat(chunks), ttlSec: shareTtl }); });
      }
      this._send(upRes, res, s, st);
      return;
    }

    // ---- rewrite path: decode, buffer (bounded), rewrite, re-compress ----
    const decoded = enc === 'identity' ? upRes : upRes.pipe(DECODERS[enc]());
    const max = this.config.limits.maxRewriteBytes;
    const chunks = [];
    let size = 0;
    let overflow = false;
    delete h['content-encoding']; delete h['content-length']; delete h['etag']; delete h['content-range']; delete h['accept-ranges'];

    const onData = (c) => {
      size += c.length;
      chunks.push(c);
      if (size > max && !overflow) {
        // Too big to rewrite: stream the rest through untouched.
        overflow = true;
        decoded.off('data', onData);
        decoded.off('end', onEnd);
        decoded.pause();
        res.writeHead(status, { ...h, ...this._ourHeaders(ctx) });
        const head = Buffer.concat(chunks);
        if (st.bucket) {
          const t = throttleStream(st.bucket);
          t.on('data', (d) => this._count(s, d.length));
          pipeline(t, res, () => {});
          t.write(head);
          decoded.pipe(t);
        } else {
          this._count(s, head.length);
          res.write(head);
          decoded.on('data', (d) => this._count(s, d.length));
          decoded.pipe(res);
        }
        decoded.resume();
      }
    };
    const onEnd = () => {
      const text = Buffer.concat(chunks).toString('latin1');
      let out, title = '';
      if (isHtml) {
        const r = rewriteHtml(text, target.href, { prefix, appOrigin: ctx.appOrigin });
        out = r.html; title = r.title;
        if (isNav && status === 200 && req.method === 'GET') this._recordHistory(s, target.href, title);
      } else out = rewriteCss(text, target.href, prefix);
      this._sendText(req, res, status, h, Buffer.from(out, 'latin1'), ctx, s, st);
    };
    decoded.on('data', onData);
    decoded.on('end', onEnd);
    decoded.on('error', (e) => {
      if (!res.headersSent) this.errorPage(res, ctx, 502, 'Proxy error', `Could not decode response (${e.code || e.message}).`, target.href, { origin: 'upstream', code: e.code || 'decode' });
      else res.destroy();
    });
  }

  _sendText(req, res, status, h, body, ctx, s, st) {
    const ae = String(req.headers['accept-encoding'] || '');
    const headers = { ...h, ...this._ourHeaders(ctx), Vary: 'Accept-Encoding' };
    const done = (err, data, encName) => {
      if (err || !encName) { headers['content-length'] = body.length; res.writeHead(status, headers); return this._send(body, res, s, st); }
      headers['content-encoding'] = encName;
      headers['content-length'] = data.length;
      res.writeHead(status, headers);
      this._send(data, res, s, st);
    };
    if (body.length < 1024) return done(null, null, null);
    if (/\bbr\b/.test(ae)) {
      zlib.brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } },
        (e, d) => done(e, d, 'br'));
    } else if (/\bgzip\b/.test(ae)) zlib.gzip(body, { level: 5 }, (e, d) => done(e, d, 'gzip'));
    else done(null, null, null);
  }

  // Send a Buffer or a Readable to the client, through the session throttle if any.
  _send(src, res, s, st) {
    const counter = new Transform({ transform: (c, _e, cb) => { this._count(s, c.length); cb(null, c); } });
    const chain = [counter];
    if (st.bucket) chain.push(throttleStream(st.bucket));
    if (Buffer.isBuffer(src)) {
      pipeline(...chain, res, () => {});
      chain[0].end(src);
    } else pipeline(src, ...chain, res, () => {});
  }

  _count(s, n) { s.bytes += n; this.stats.inc('bytesOut', n); }

  _recordHistory(s, url, title) {
    const ud = this.store.userData(s.username);
    if (!ud.prefs.recordHistory) return;
    if (ud.history[0] && ud.history[0].url === url) { ud.history[0].t = Date.now(); if (title) ud.history[0].title = title; }
    else ud.history.unshift({ url, title, t: Date.now() });
    if (ud.history.length > 200) ud.history.length = 200;
    this.store.touchUserData();
  }

  _acceptEncoding(clientAe) {
    const ae = String(clientAe || '');
    const list = ['br', 'gzip', 'deflate'].filter((e) => new RegExp(`\\b${e}\\b`).test(ae));
    return list.join(', ') || 'identity';
  }

  _upstreamHeaders(req, target, cookieHeader, acceptEnc) {
    const out = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP_REQ.has(k) || DROP_REQ_PREFIX.some((p) => k.startsWith(p))) continue;
      out[k] = v;
    }
    if (!BODY_METHODS.has(req.method)) { delete out['content-length']; delete out['content-type']; }
    out['accept-encoding'] = acceptEnc;
    if (cookieHeader) out.cookie = cookieHeader;
    if (BODY_METHODS.has(req.method)) out.origin = target.origin;
    const dest = String(req.headers['sec-fetch-dest'] || '');
    if (dest && dest !== 'document' && dest !== 'iframe') out.referer = target.origin + '/';
    if (!out['user-agent']) out['user-agent'] = 'Mozilla/5.0 (compatible; LFB/1.0)';
    return out;
  }

  _ourHeaders(ctx) {
    const o = ctx.appOrigin;
    return {
      // Opaque-origin sandbox: proxied scripts can run but cannot touch the app's
      // origin (cookies, storage, /api). Network access is confined to the proxy.
      'Content-Security-Policy':
        `sandbox allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-presentation; ` +
        `default-src 'self' ${o} data: blob: 'unsafe-inline' 'unsafe-eval'; ` +
        `form-action 'self' ${o}; base-uri 'self' ${o}; frame-ancestors 'self' ${o}; worker-src 'self' ${o} blob:`,
      'Access-Control-Allow-Origin': '*',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Robots-Tag': 'noindex, nofollow'
    };
  }

  // Serve an offline fixture through the real rewrite + send pipeline, so the demo
  // exercises HTML rewriting, the sandbox, history and diagnostics with no network.
  serveDemo(req, res, { ctx, s, st, target, prefix, isNav }) {
    const fx = demoFixture(target);
    if (!fx) {
      // A known-looking demo host with no fixture is a genuine LFB-origin block, so the
      // "Blocked by: LFB" diagnostics can be shown offline.
      return this.errorPage(res, ctx, 403, 'Destination blocked',
        `${target.hostname} is not in the offline demo set.`, target.href, { origin: 'lfb', code: 'demo_not_found' });
    }
    const h = { 'content-type': fx.contentType };
    if (/html/i.test(fx.contentType)) {
      const r = rewriteHtml(fx.body, target.href, { prefix, appOrigin: ctx.appOrigin });
      if (isNav && req.method === 'GET') this._recordHistory(s, target.href, r.title);
      return this._sendText(req, res, fx.status, h, Buffer.from(r.html, 'latin1'), ctx, s, st);
    }
    const body = Buffer.from(fx.body, 'utf8');
    h['content-length'] = body.length;
    res.writeHead(fx.status, { ...h, ...this._ourHeaders(ctx) });
    if (req.method === 'HEAD') return res.end();
    this._send(body, res, s, st);
  }

  // origin says WHO stopped the request, so a user can tell an LFB policy apart from
  // an external failure: 'lfb' (our own policy/limits), 'upstream' (the site or the
  // network beyond LFB) or 'client' (a malformed request from the browser).
  errorPage(res, ctx, status, title, message, url = '', opts = {}) {
    if (res.headersSent) { res.destroy(); return; }
    const origin = opts.origin || (status >= 500 ? 'upstream' : 'lfb');
    const code = String(opts.code || '').slice(0, 40);
    const SRC = {
      lfb: ['LFB', 'Stopped by LFB itself \u2014 your own destination policy or rate limit, not the site or the network.'],
      upstream: ['the site or network', 'LFB allowed this request; the destination site or the network beyond LFB did not complete it.'],
      client: ['the request', 'The address or method the browser sent could not be used.']
    };
    const [srcLabel, srcExplain] = SRC[origin] || SRC.lfb;
    const navMsg = JSON.stringify({ lfb: 'nav', url, title, error: status, origin, code }).replace(/</g, '\\u003c');
    const body = Buffer.from(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#0d1016;color:#e6e9ef;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.c{max-width:520px;padding:32px;text-align:center}.s{font-size:56px;font-weight:700;color:#3a4252;letter-spacing:-2px}h1{font-size:20px;margin:6px 0 10px}
p{color:#9aa3b2;margin:0 0 6px;word-break:break-word}code{color:#7aa2ff;font-size:13px}
.src{margin-top:18px;padding-top:14px;border-top:1px solid #222838;font-size:13px}.src b{color:#e6e9ef}.hint{color:#6b7488;font-size:12px}</style></head>
<body><div class="c"><div class="s">${status}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${url ? `<p><code>${escapeHtml(url.slice(0, 300))}</code></p>` : ''}
<p class="src">Blocked by: <b>${escapeHtml(srcLabel)}</b>${code ? ` <code>${escapeHtml(code)}</code>` : ''}</p><p class="hint">${escapeHtml(srcExplain)}</p></div>
<script>try{parent.postMessage(${navMsg},${JSON.stringify(ctx.appOrigin)})}catch(e){}</script></body></html>`);
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store',
      'X-LFB-Error-Origin': origin, 'X-LFB-Error-Code': code || String(status), ...this._ourHeaders(ctx) });
    res.end(body);
  }
}

module.exports = { Proxy };
