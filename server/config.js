'use strict';
// Configuration: built-in defaults <- config.json <- environment variables.
// Runtime-editable settings (allowlist, limits) live in data/settings.json and are
// managed through the admin dashboard; see store.js.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  host: '0.0.0.0',
  port: 8080,
  // Public origin(s) the app is reached through. Used for Host-header validation
  // (DNS-rebinding protection for the app itself) and Origin checks. Empty = accept
  // the request's own Host only if it is listed in allowedHosts or is localhost.
  allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
  trustProxy: false,            // honour X-Forwarded-For / X-Forwarded-Proto (behind Caddy/nginx)
  demo: false,                  // offline demo mode: serve *.demo hosts from bundled fixtures (LFB_DEMO=1)
  dataDir: path.join(ROOT, 'data'),
  tls: {
    enabled: false,
    certFile: '',
    keyFile: '',
    redirectHttpPort: 0          // e.g. 80 → issues 308 redirects to HTTPS. 0 = off
  },
  // Remote desktop at /desktop/ (see Dockerfile.desktop). url = the noVNC/websockify
  // service to forward to; empty = feature off. access: 'admin' (admins only) or 'all'
  // (every signed-in user). Everyone shares the same desktop.
  desktop: {
    url: '',
    access: 'admin'
  },
  session: {
    idleMinutes: 60,
    absoluteHours: 24,
    maxPerUser: 10
  },
  limits: {
    requestTimeoutMs: 20000,     // total upstream time budget
    connectTimeoutMs: 8000,
    maxRewriteBytes: 8 * 1024 * 1024,   // HTML/CSS larger than this is streamed un-rewritten
    maxRequestBodyBytes: 2 * 1024 * 1024,
    maxSockets: 256,             // pooled sockets per upstream origin
    maxFreeSockets: 32
  },
  cache: {
    enabled: true,
    maxBytes: 64 * 1024 * 1024,
    maxEntryBytes: 4 * 1024 * 1024,
    maxTtlSeconds: 3600
  },
  security: {
    // Leave false in production. Tests flip it on to reach a loopback upstream.
    allowPrivateNetworks: false,
    allowedPorts: [80, 443, 8080, 8443],
    loginRateLimit: { capacity: 8, refillPerMinute: 4 }
  },
  // Defaults for runtime settings; persisted copies in data/settings.json win.
  runtime: {
    destinationMode: 'allowlist',   // 'allowlist' | 'open' (any public host; SSRF rules still apply)
    allowlist: [
      'example.com', '*.example.com',
      'duckduckgo.com', '*.duckduckgo.com',
      'wikipedia.org', '*.wikipedia.org', '*.wikimedia.org',
      'news.ycombinator.com',
      'developer.mozilla.org',
      'github.com', '*.githubusercontent.com', 'githubassets.com', '*.githubassets.com'
    ],
    denylist: [],
    proxyRateLimit: { capacity: 120, refillPerSecond: 30 },   // per session
    bandwidthKBps: 0,                                          // per session, 0 = unlimited
    searchEngine: 'https://html.duckduckgo.com/html/?q=%s',
    registrationOpen: false
  }
};

function deepMerge(base, over) {
  if (over === undefined || over === null) return base;
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
  return out;
}

function envOverrides(env) {
  const o = {};
  if (env.LFB_HOST) o.host = env.LFB_HOST;
  // Hosting platforms (Render, Railway, Koyeb, Fly…) tell the app which port to use via PORT.
  if (env.LFB_PORT || env.PORT) o.port = Number(env.LFB_PORT || env.PORT);
  const hosts = [];
  if (env.LFB_ALLOWED_HOSTS) hosts.push(...env.LFB_ALLOWED_HOSTS.split(',').map((s) => s.trim()).filter(Boolean));
  // Render sets this to the service's public domain (e.g. lfb-abcd.onrender.com).
  if (env.RENDER_EXTERNAL_HOSTNAME) hosts.push(env.RENDER_EXTERNAL_HOSTNAME.trim());
  if (hosts.length) o.allowedHosts = [...new Set([...DEFAULTS.allowedHosts, ...hosts])];
  if (env.LFB_DESTINATION_MODE) o.runtime = { destinationMode: env.LFB_DESTINATION_MODE };
  if (env.LFB_TRUST_PROXY) o.trustProxy = env.LFB_TRUST_PROXY === '1' || env.LFB_TRUST_PROXY === 'true';
  if (env.LFB_DEMO) o.demo = env.LFB_DEMO === '1' || env.LFB_DEMO === 'true';
  if (env.LFB_DATA_DIR) o.dataDir = path.resolve(env.LFB_DATA_DIR);
  if (env.LFB_DESKTOP_URL !== undefined || env.LFB_DESKTOP_ACCESS) {
    o.desktop = {};
    if (env.LFB_DESKTOP_URL !== undefined) o.desktop.url = env.LFB_DESKTOP_URL.trim();
    if (env.LFB_DESKTOP_ACCESS) o.desktop.access = env.LFB_DESKTOP_ACCESS.trim().toLowerCase();
  }
  if (env.LFB_TLS_CERT || env.LFB_TLS_KEY) {
    o.tls = { enabled: true, certFile: env.LFB_TLS_CERT || '', keyFile: env.LFB_TLS_KEY || '' };
  }
  return o;
}

function validate(cfg) {
  const errs = [];
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) errs.push('port must be 0-65535');
  if (!Array.isArray(cfg.allowedHosts)) errs.push('allowedHosts must be an array');
  if (cfg.tls.enabled && (!cfg.tls.certFile || !cfg.tls.keyFile)) errs.push('tls.enabled requires certFile and keyFile');
  if (!['allowlist', 'open'].includes(cfg.runtime.destinationMode)) errs.push('runtime.destinationMode must be allowlist|open');
  if (!['admin', 'all'].includes(cfg.desktop.access)) errs.push('desktop.access must be admin|all');
  if (cfg.desktop.url) {
    let u = null;
    try { u = new URL(cfg.desktop.url); } catch { /* reported below */ }
    if (!u || u.protocol !== 'http:' || u.pathname !== '/' || u.search) errs.push('desktop.url must look like http://127.0.0.1:6080');
  }
  if (!Array.isArray(cfg.security.allowedPorts)) errs.push('security.allowedPorts must be an array');
  if (errs.length) throw new Error('Invalid configuration:\n  - ' + errs.join('\n  - '));
  return cfg;
}

function loadConfig({ file, env = process.env, overrides } = {}) {
  let cfg = DEFAULTS;
  const cfgFile = file || env.LFB_CONFIG || path.join(ROOT, 'config.json');
  if (fs.existsSync(cfgFile)) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); }
    catch (e) { throw new Error(`Cannot parse ${cfgFile}: ${e.message}`); }
    cfg = deepMerge(cfg, parsed);
  }
  cfg = deepMerge(cfg, envOverrides(env));
  if (overrides) cfg = deepMerge(cfg, overrides);
  return validate(cfg);
}

module.exports = { loadConfig, DEFAULTS, deepMerge, ROOT };
