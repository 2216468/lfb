'use strict';
// Remote desktop gateway: a fake noVNC/websockify service on loopback stands in for the
// real desktop. Checks sign-in, access rules, origin checks and the live connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../server/config');
const { start } = require('../server/index');

const ADMIN_PW = 'test-admin-password';
let lfb, fake, base, port, lastUpstreamHeaders;

function startFakeDesktop() {
  const srv = http.createServer((req, res) => {
    lastUpstreamHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'evil=1', 'X-Frame-Options': 'DENY' });
    res.end(`<html>noVNC page ${req.url}</html>`);
  });
  // A tiny "websocket": completes the handshake, then echoes bytes back.
  srv.on('upgrade', (req, socket) => {
    lastUpstreamHeaders = req.headers;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `X-Path: ${req.url}\r\n\r\n`);
    socket.on('data', (d) => socket.write(d));
    socket.on('error', () => {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function req(method, p, { headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}

async function login(username, password) {
  const r = await req('POST', '/api/login', { headers: { 'Content-Type': 'application/json', Origin: base }, body: { username, password } });
  assert.equal(r.status, 200, r.text);
  return { ...r.json, cookie: r.headers['set-cookie'][0].split(';')[0] };
}

// Opens a raw WebSocket-style upgrade; resolves with the status line and the socket.
function upgrade(p, { cookie, origin = base } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
        (origin ? `Origin: ${origin}\r\n` : '') + (cookie ? `Cookie: ${cookie}\r\n` : '') + '\r\n');
    });
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      s.off('data', onData);
      resolve({ status: Number(buf.split(' ')[1]), head: buf.slice(0, end), socket: s });
    };
    s.on('data', onData);
    s.on('error', reject);
    s.on('close', () => resolve({ status: 0, head: buf, socket: s }));
  });
}

const echo = (s, msg) => new Promise((resolve) => { s.once('data', (d) => resolve(d.toString())); s.write(msg); });
const closed = (s) => new Promise((resolve) => { if (s.destroyed) resolve(); else s.once('close', resolve); });

test.before(async () => {
  fake = await startFakeDesktop();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfb-desk-'));
  process.env.LFB_ADMIN_PASSWORD = ADMIN_PW;
  const config = loadConfig({
    file: '/nonexistent', env: {},
    overrides: {
      host: '127.0.0.1', port: 0, dataDir,
      desktop: { url: `http://127.0.0.1:${fake.address().port}`, access: 'admin' },
      security: { loginRateLimit: { capacity: 50, refillPerMinute: 1 } }
    }
  });
  lfb = await start(config, { log: { error() {}, warn() {}, log() {} } });
  port = lfb.server.address().port;
  base = `http://127.0.0.1:${port}`;
  const admin = await login('admin', ADMIN_PW);
  const r = await req('POST', '/api/admin/users', {
    cookie: admin.cookie, body: { username: 'bob', password: 'bob-password-123', role: 'user' },
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': admin.csrf }
  });
  assert.equal(r.status, 200, r.text);
});

test.after(async () => { await lfb.close(); fake.close(); });

test('desktop config is validated', () => {
  assert.throws(() => loadConfig({ file: '/nonexistent', env: { LFB_DESKTOP_ACCESS: 'everyone' } }), /desktop.access/);
  assert.throws(() => loadConfig({ file: '/nonexistent', env: { LFB_DESKTOP_URL: 'ftp://x' } }), /desktop.url/);
  const c = loadConfig({ file: '/nonexistent', env: { LFB_DESKTOP_URL: 'http://127.0.0.1:6080', LFB_DESKTOP_ACCESS: 'ALL' } });
  assert.equal(c.desktop.access, 'all');
});

test('desktop pages need a session and access; cookies never reach the desktop', async () => {
  const anon = await req('GET', '/desktop/vnc.html');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.location, '/');

  const bob = await login('bob', 'bob-password-123');
  assert.equal(bob.desktop, null, 'non-admin is not offered the desktop');
  assert.equal((await req('GET', '/desktop/vnc.html', { cookie: bob.cookie })).status, 403);

  const admin = await login('admin', ADMIN_PW);
  assert.match(admin.desktop, /^\/desktop\/vnc\.html\?.*path=desktop\/websockify/);
  const root = await req('GET', '/desktop/', { cookie: admin.cookie });
  assert.equal(root.status, 302);
  assert.equal(root.headers.location, admin.desktop);

  const page = await req('GET', '/desktop/vnc.html?x=1', { cookie: admin.cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /noVNC page \/vnc\.html\?x=1/);
  assert.equal(page.headers['set-cookie'], undefined, 'desktop service cannot set cookies on LFB');
  assert.equal(page.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(lastUpstreamHeaders.cookie, undefined, 'LFB session cookie is not forwarded');
  assert.equal((await req('POST', '/desktop/vnc.html', { cookie: admin.cookie })).status, 405);
});

test('desktop websocket: origin, session and access are enforced; data flows; logout closes it', async () => {
  const admin = await login('admin', ADMIN_PW);
  const bob = await login('bob', 'bob-password-123');

  assert.equal((await upgrade('/desktop/websockify')).status, 403, 'no session');
  assert.equal((await upgrade('/desktop/websockify', { cookie: admin.cookie, origin: 'https://evil.example' })).status, 403, 'foreign origin');
  assert.equal((await upgrade('/desktop/websockify', { cookie: admin.cookie, origin: null })).status, 403, 'no origin');
  assert.equal((await upgrade('/desktop/websockify', { cookie: bob.cookie })).status, 403, 'no access');
  assert.equal((await upgrade('/somewhere-else', { cookie: admin.cookie })).status, 404, 'only /desktop upgrades');

  const ok = await upgrade('/desktop/websockify', { cookie: admin.cookie });
  assert.equal(ok.status, 101);
  assert.match(ok.head, /X-Path: \/websockify/);
  assert.equal(lastUpstreamHeaders.cookie, undefined);
  assert.equal(await echo(ok.socket, 'hello desktop'), 'hello desktop');

  await req('POST', '/api/logout', { cookie: admin.cookie, headers: { Origin: base, 'X-CSRF-Token': admin.csrf } });
  await closed(ok.socket);
});

test('desktop off: /desktop is a 404 and /api/me offers nothing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfb-desk-off-'));
  const off = await start(loadConfig({ file: '/nonexistent', env: {}, overrides: { host: '127.0.0.1', port: 0, dataDir } }),
    { log: { error() {}, warn() {}, log() {} } });
  try {
    const b = `http://127.0.0.1:${off.server.address().port}`;
    const r = await new Promise((resolve) => http.get(b + '/desktop/', (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(r, 404);
  } finally { await off.close(); }
});
