'use strict';
// End-to-end: real LFB server + a local upstream site on loopback.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../server/config');
const { start } = require('../server/index');

const ADMIN_PW = 'test-admin-password';
let lfb, upstream, base, up, upPort;

function startUpstream() {
  const srv = http.createServer((req, res) => {
    const u = req.url;
    if (u === '/redirect') { res.writeHead(302, { Location: '/landing?from=redirect' }); return res.end(); }
    if (u === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
      return res.end(zlib.gzipSync('<html><head></head><body><a href="/zipped">z</a></body></html>'));
    }
    if (u === '/cookie') { res.writeHead(200, { 'Set-Cookie': 'track=1; Path=/', 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (u === '/headers') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(req.headers)); }
    if (u === '/asset.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=300', ETag: '"v1"' }); return res.end('console.log(1)'); }
    if (u === '/slow') { return setTimeout(() => { if (!res.destroyed) { res.writeHead(200); res.end('late'); } }, 3000); }
    if (u === '/upload' && req.method === 'POST') {
      let n = 0; req.on('data', (c) => { n += c.length; }); req.on('end', () => { res.writeHead(200); res.end(String(n)); });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'", 'Clear-Site-Data': '"*"' });
    res.end(`<html><head><title>Upstream ${u}</title></head><body><a href="/next">n</a><img src="http://cdn.example/x.png"></body></html>`);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function req(method, p, { headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString()); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: buf.toString(), json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    r.end();
  });
}

const jsonHeaders = () => ({ 'Content-Type': 'application/json', Origin: base });

async function login(username = 'admin', password = ADMIN_PW) {
  const r = await req('POST', '/api/login', { headers: jsonHeaders(), body: { username, password } });
  if (r.status !== 200) return r;
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  return { ...r.json, cookie, raw: r };
}

const api = (s, method, p, body) => req(method, p, {
  cookie: s.cookie, body, headers: { ...jsonHeaders(), 'X-CSRF-Token': s.csrf }
});

test.before(async () => {
  upstream = await startUpstream();
  upPort = upstream.address().port;
  up = `http/127.0.0.1:${upPort}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfb-int-'));
  process.env.LFB_ADMIN_PASSWORD = ADMIN_PW;
  const config = loadConfig({
    file: '/nonexistent', env: {},
    overrides: {
      host: '127.0.0.1', port: 0, dataDir,
      limits: { requestTimeoutMs: 1000, maxRequestBodyBytes: 1024 },
      security: { allowPrivateNetworks: true, allowedPorts: [80, 443, upPort], loginRateLimit: { capacity: 25, refillPerMinute: 1 } },
      runtime: { allowlist: ['127.0.0.1'], proxyRateLimit: { capacity: 1000, refillPerSecond: 1000 } }
    }
  });
  lfb = await start(config, { log: { error() {} } });
  base = `http://127.0.0.1:${lfb.server.address().port}`;
  delete process.env.LFB_ADMIN_PASSWORD;
});

test.after(async () => { await lfb.close(); upstream.close(); });

test('serves the app shell with strict security headers and pre-compressed assets', async () => {
  const r = await req('GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  const m = /\/static\/app\.css\?v=([\w-]+)/.exec(r.text);
  assert.ok(m, 'asset URLs are content-versioned');
  const css = await req('GET', `/static/app.css?v=${m[1]}`, { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(css.headers['content-encoding'], 'br');
  assert.match(css.headers['cache-control'], /immutable/);
  const again = await req('GET', '/', { headers: { 'If-None-Match': r.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal((await req('GET', '/static/../server/auth.js')).status, 404);
});

test('rejects unknown Host headers (DNS rebinding against the app)', async () => {
  const r = await req('GET', '/', { headers: { Host: 'rebind.attacker.example' } });
  assert.equal(r.status, 421);
});

test('authentication: failure, success, session cookie flags, /api/me', async () => {
  assert.equal((await req('GET', '/api/me')).status, 401);
  const bad = await login('admin', 'wrong-password');
  assert.equal(bad.status, 401);
  const s = await login();
  assert.equal(s.user.role, 'admin');
  assert.match(s.raw.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const me = await req('GET', '/api/me', { cookie: s.cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.username, 'admin');
});

test('CSRF token and Origin are required for state-changing API calls', async () => {
  const s = await login();
  const noToken = await req('DELETE', '/api/history', { cookie: s.cookie, headers: { Origin: base } });
  assert.equal(noToken.status, 403);
  const crossOrigin = await req('DELETE', '/api/history', { cookie: s.cookie, headers: { Origin: 'https://evil.example', 'X-CSRF-Token': s.csrf } });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await req('DELETE', '/api/history', { cookie: s.cookie, headers: { 'Sec-Fetch-Site': 'cross-site', 'X-CSRF-Token': s.csrf } });
  assert.equal(crossSite.status, 403);
  const ok = await api(s, 'DELETE', '/api/history');
  assert.equal(ok.status, 200);
  const wrongType = await req('POST', '/api/bookmarks', { cookie: s.cookie, headers: { Origin: base, 'X-CSRF-Token': s.csrf, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(wrongType.status, 415);
});

test('proxy rewrites HTML, strips hostile upstream headers and records history', async () => {
  const s = await login();
  const r = await req('GET', `/p/${s.proxyToken}/${up}/page`, { headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes(`href="/p/${s.proxyToken}/${up}/next"`));
  assert.ok(r.text.includes(`src="/p/${s.proxyToken}/http/cdn.example/x.png"`));
  assert.ok(r.text.includes('parent.postMessage'), 'shim injected');
  assert.match(r.headers['content-security-policy'], /^sandbox allow-scripts/);
  assert.ok(!/allow-same-origin/.test(r.headers['content-security-policy']));
  assert.equal(r.headers['x-frame-options'], undefined);
  assert.equal(r.headers['clear-site-data'], undefined);
  const h = await api(s, 'GET', '/api/history');
  assert.equal(h.json.history[0].url, `http://127.0.0.1:${upPort}/page`);
  assert.equal(h.json.history[0].title, 'Upstream /page');
});

test('proxy rewrites redirects, decodes gzip, re-compresses for client', async () => {
  const s = await login();
  const r = await req('GET', `/p/${s.proxyToken}/${up}/redirect`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, `/p/${s.proxyToken}/${up}/landing?from=redirect`);
  const g = await req('GET', `/p/${s.proxyToken}/${up}/gzip`);
  assert.ok(g.text.includes(`/p/${s.proxyToken}/${up}/zipped`));
  assert.equal(g.headers['content-encoding'], undefined, 'small bodies sent identity');
});

test('upstream cookies stay server-side; client cookies and identity headers never leak upstream', async () => {
  const s = await login();
  const c = await req('GET', `/p/${s.proxyToken}/${up}/cookie`);
  assert.equal(c.headers['set-cookie'], undefined);
  const h = await req('GET', `/p/${s.proxyToken}/${up}/headers`, {
    cookie: s.cookie, headers: { 'X-Forwarded-For': '1.2.3.4', 'X-CSRF-Token': 'secret', 'Accept-Language': 'fr' }
  });
  assert.equal(h.json.cookie, 'track=1', 'only the server-side jar cookie is sent');
  assert.equal(h.json['x-forwarded-for'], undefined);
  assert.equal(h.json['x-csrf-token'], undefined);
  assert.equal(h.json['accept-language'], 'fr');
});

test('cacheable public assets are served from the cache, with 304 support', async () => {
  const s = await login();
  const p = `/p/${s.proxyToken}/${up}/asset.js`;
  const a = await req('GET', p);
  assert.equal(a.headers['x-lfb-cache'], undefined);
  const b = await req('GET', p);
  assert.equal(b.headers['x-lfb-cache'], 'HIT');
  assert.equal(b.text, 'console.log(1)');
  const c = await req('GET', p, { headers: { 'If-None-Match': '"v1"' } });
  assert.equal(c.status, 304);
});

test('destination policy: allowlist, invalid tokens, CORS preflight', async () => {
  const s = await login();
  const blocked = await req('GET', `/p/${s.proxyToken}/https/not-allowed.example/`);
  assert.equal(blocked.status, 403);
  assert.match(blocked.text, /not on the approved destination list/);
  // Diagnostics: an allowlist block is LFB's own doing, labelled 'lfb', not 'upstream'.
  assert.equal(blocked.headers['x-lfb-error-origin'], 'lfb', 'allowlist block is internal');
  assert.equal(blocked.headers['x-lfb-error-code'], 'not_allowed');
  assert.match(blocked.text, /Blocked by/);
  assert.equal((await req('GET', `/p/${s.proxyToken}/https/127.0.0.1:22/`)).status, 403, 'port not allowed');
  assert.equal((await req('GET', '/p/invalidtokeninvalid/http/127.0.0.1/')).status, 401);
  assert.equal((await req('GET', `/p/${s.proxyToken}/gopher/x/`)).status, 400);
  const pre = await req('OPTIONS', `/p/${s.proxyToken}/${up}/headers`, { headers: { 'Access-Control-Request-Headers': 'x-thing' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], '*');
});

test('upstream timeouts and request body limits', async () => {
  const s = await login();
  const t = await req('GET', `/p/${s.proxyToken}/${up}/slow`);
  assert.equal(t.status, 504);
  const small = await req('POST', `/p/${s.proxyToken}/${up}/upload`, { body: Buffer.alloc(500), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(small.text, '500');
  const big = await req('POST', `/p/${s.proxyToken}/${up}/upload`, { body: Buffer.alloc(5000), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(big.status, 413);
});

test('bookmarks, prefs and validation', async () => {
  const s = await login();
  const add = await api(s, 'POST', '/api/bookmarks', { url: 'https://example.com/', title: 'Ex' });
  assert.equal(add.status, 200);
  assert.equal((await api(s, 'POST', '/api/bookmarks', { url: 'https://example.com/' })).status, 409);
  assert.equal((await api(s, 'POST', '/api/bookmarks', { url: 'javascript:alert(1)' })).status, 400);
  const list = await api(s, 'GET', '/api/bookmarks');
  assert.equal(list.json.bookmarks.length, 1);
  assert.equal((await api(s, 'DELETE', `/api/bookmarks/${add.json.bookmark.id}`)).status, 200);
  const prefs = await api(s, 'PUT', '/api/prefs', { homepage: 'https://example.com/', recordHistory: false });
  assert.deepEqual(prefs.json.prefs, { homepage: 'https://example.com/', recordHistory: false });
  assert.equal((await api(s, 'PUT', '/api/prefs', { homepage: 'file:///etc/passwd' })).status, 400);
  await api(s, 'PUT', '/api/prefs', { homepage: '', recordHistory: true });
});

test('admin: role enforcement, user management, settings take effect immediately', async () => {
  const admin = await login();
  const created = await api(admin, 'POST', '/api/admin/users', { username: 'carol', password: 'carol-password-1', role: 'user' });
  assert.equal(created.status, 200);
  const carol = await login('carol', 'carol-password-1');
  assert.equal((await api(carol, 'GET', '/api/admin/overview')).status, 403);
  assert.equal((await api(carol, 'PUT', '/api/admin/settings', { destinationMode: 'open' })).status, 403);

  const ov = await api(admin, 'GET', '/api/admin/overview');
  assert.ok(ov.json.stats.counters.proxyRequests > 0);
  assert.ok(ov.json.sessions >= 2);

  assert.equal((await api(admin, 'PUT', '/api/admin/settings', { allowlist: ['bad pattern!'] })).status, 400);
  assert.equal((await api(admin, 'PUT', '/api/admin/settings', { searchEngine: 'https://x.example/?q=' })).status, 400);
  const upd = await api(admin, 'PUT', '/api/admin/settings', { denylist: ['127.0.0.1'] });
  assert.equal(upd.status, 200);
  assert.equal((await req('GET', `/p/${carol.proxyToken}/${up}/page`)).status, 403, 'denylist applied live');
  await api(admin, 'PUT', '/api/admin/settings', { denylist: [] });

  const disabled = await api(admin, 'PATCH', '/api/admin/users/carol', { disabled: true });
  assert.equal(disabled.status, 200);
  assert.equal((await req('GET', '/api/me', { cookie: carol.cookie })).status, 401, 'disabling revokes sessions');
  assert.equal((await api(admin, 'DELETE', '/api/admin/users/admin')).status, 400, 'last admin protected');
  assert.equal((await api(admin, 'DELETE', '/api/admin/users/carol')).status, 200);
});

test('proxy rate limiting returns 429 with Retry-After', async () => {
  const admin = await login();
  await api(admin, 'PUT', '/api/admin/settings', { proxyRateLimit: { capacity: 3, refillPerSecond: 0.1 } });
  const s = await login();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await req('GET', `/p/${s.proxyToken}/${up}/headers`)).status);
  assert.deepEqual(codes.slice(0, 3), [200, 200, 200]);
  assert.equal(codes[4], 429);
  await api(admin, 'PUT', '/api/admin/settings', { proxyRateLimit: { capacity: 1000, refillPerSecond: 1000 } });
});

test('logout destroys the session and its proxy token', async () => {
  const s = await login();
  assert.equal((await api(s, 'POST', '/api/logout')).status, 200);
  assert.equal((await req('GET', '/api/me', { cookie: s.cookie })).status, 401);
  assert.equal((await req('GET', `/p/${s.proxyToken}/${up}/page`)).status, 401);
});

test('login is rate limited per IP / username', async () => {
  let last;
  for (let i = 0; i < 30; i++) last = await login('nobody', 'wrong-password-x');
  assert.equal(last.status, 429);
});
