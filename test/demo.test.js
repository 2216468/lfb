'use strict';
// Offline demo mode: *.demo hosts are served from bundled fixtures, with no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../server/config');
const { start } = require('../server/index');

const ADMIN_PW = 'demo-admin-password';
let lfb, base;

function req(method, p, { headers = {}, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null; try { json = JSON.parse(buf.toString()); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text: buf.toString(), json });
      });
    });
    r.on('error', reject);
    if (method === 'POST') r.write(JSON.stringify({ username: 'admin', password: ADMIN_PW }));
    r.end();
  });
}

async function login() {
  const r = await req('POST', '/api/login', { headers: { 'Content-Type': 'application/json', Origin: base } });
  return { ...r.json, cookie: r.headers['set-cookie'][0].split(';')[0] };
}

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfb-demo-'));
  process.env.LFB_ADMIN_PASSWORD = ADMIN_PW;
  const config = loadConfig({ file: '/nonexistent', env: {}, overrides: { host: '127.0.0.1', port: 0, dataDir, demo: true } });
  lfb = await start(config, { log: { error() {} } });
  base = `http://127.0.0.1:${lfb.server.address().port}`;
  delete process.env.LFB_ADMIN_PASSWORD;
});

test.after(async () => { await lfb.close(); });

test('me payload advertises demo mode', async () => {
  const s = await login();
  assert.equal(s.demo, true);
});

test('demo host is served from a fixture with cross-links rewritten to proxy paths', async () => {
  const s = await login();
  const r = await req('GET', `/p/${s.proxyToken}/https/home.demo/`, { cookie: s.cookie, headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(r.status, 200);
  assert.match(r.text, /OFFLINE DEMO/);
  assert.match(r.text, /Welcome to the LFB offline demo/);
  // Absolute links to other demo hosts are rewritten through the real proxy pipeline.
  assert.match(r.text, new RegExp(`href="/p/${s.proxyToken}/http/wiki\\.demo/"`));
  assert.match(r.text, new RegExp(`href="/p/${s.proxyToken}/http/news\\.demo/"`));
});

test('nested fixture path and the JSON fetch fragment both resolve offline', async () => {
  const s = await login();
  const article = await req('GET', `/p/${s.proxyToken}/http/wiki.demo/lfb`, { cookie: s.cookie });
  assert.equal(article.status, 200);
  assert.match(article.text, /Lightweight Funny Browser/);
  const frag = await req('GET', `/p/${s.proxyToken}/http/news.demo/more`, { cookie: s.cookie });
  assert.equal(frag.status, 200);
  assert.match(frag.headers['content-type'], /application\/json/);
  assert.ok(Array.isArray(frag.json.items) && frag.json.items.length === 3);
});

test('unknown demo host is a genuine LFB-origin block (diagnostics work offline)', async () => {
  const s = await login();
  const r = await req('GET', `/p/${s.proxyToken}/https/nope.demo/`, { cookie: s.cookie });
  assert.equal(r.status, 403);
  assert.equal(r.headers['x-lfb-error-origin'], 'lfb');
  assert.equal(r.headers['x-lfb-error-code'], 'demo_not_found');
  assert.match(r.text, /Blocked by/);
});
