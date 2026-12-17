#!/usr/bin/env node
'use strict';
// Entry point: load config, start HTTP or HTTPS listener (+ optional HTTP→HTTPS
// redirect), graceful shutdown.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { loadConfig } = require('./config');
const { createApp } = require('./app');

function tune(server) {
  server.keepAliveTimeout = 65_000;   // longer than typical reverse-proxy idle timeouts
  server.headersTimeout = 20_000;     // slowloris protection
  server.requestTimeout = 120_000;
  server.maxHeadersCount = 100;
  return server;
}

function start(config, opts = {}) {
  const app = createApp(config, opts);
  let server;
  if (config.tls.enabled) {
    const tlsOpts = {
      cert: fs.readFileSync(config.tls.certFile), key: fs.readFileSync(config.tls.keyFile),
      minVersion: 'TLSv1.2', honorCipherOrder: true, ALPNProtocols: ['http/1.1']
    };
    server = tune(https.createServer(tlsOpts, app.handler));
    // Reload certificates when they change (e.g. certbot renewal) without restart.
    let reloadTimer = null;
    const reload = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        try {
          server.setSecureContext({ ...tlsOpts, cert: fs.readFileSync(config.tls.certFile), key: fs.readFileSync(config.tls.keyFile) });
          console.log('[lfb] TLS certificate reloaded');
        } catch (e) { console.error('[lfb] TLS reload failed:', e.message); }
      }, 2000);
    };
    try { fs.watch(config.tls.certFile, reload).unref(); } catch { /* optional */ }
  } else {
    server = tune(http.createServer(app.handler));
  }

  server.on('upgrade', app.upgrade);

  let redirect = null;
  if (config.tls.enabled && config.tls.redirectHttpPort) {
    redirect = tune(http.createServer((req, res) => {
      const host = String(req.headers.host || '').replace(/:\d+$/, '');
      const allowed = config.allowedHosts.includes('*') || config.allowedHosts.includes(host.toLowerCase());
      if (!allowed) { res.writeHead(421); return res.end(); }
      const port = config.port === 443 ? '' : `:${config.port}`;
      res.writeHead(308, { Location: `https://${host}${port}${req.url}` });
      res.end();
    }));
    redirect.listen(config.tls.redirectHttpPort, config.host);
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve({ app, server, redirect, close: () => shutdown(app, server, redirect) });
    });
  });
}

function shutdown(app, server, redirect) {
  return new Promise((resolve) => {
    if (redirect) redirect.close();
    server.close(() => resolve());
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 5000).unref();
    app.close();
  });
}

if (require.main === module) {
  let config;
  try { config = loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }
  start(config).then(({ app, server, close }) => {
    const addr = server.address();
    const scheme = config.tls.enabled ? 'https' : 'http';
    console.log(`[lfb] Lightweight Funny Browser listening on ${scheme}://${addr.address}:${addr.port}`);
    console.log(`[lfb] destination mode: ${app.store.runtime.destinationMode}; data dir: ${config.dataDir}`);
    if (app.desktop.enabled) console.log(`[lfb] remote desktop at /desktop/ -> ${config.desktop.url} (access: ${config.desktop.access})`);
    if (!config.tls.enabled && !config.trustProxy) {
      console.warn('[lfb] WARNING: TLS is off. Use HTTPS (tls.* in config.json, or a reverse proxy with trustProxy) for anything but local testing.');
    }
    if (app.bootstrapPassword) {
      console.log('\n  ┌──────────────────────────────────────────────────────┐');
      console.log('  │  First run: created administrator account            │');
      console.log(`  │  username: admin                                     │`);
      console.log(`  │  password: ${app.bootstrapPassword.padEnd(42)}│`);
      console.log('  │  Sign in and change it under Settings.               │');
      console.log('  └──────────────────────────────────────────────────────┘\n');
    }
    let stopping = false;
    const stop = (sig) => {
      if (stopping) return;
      stopping = true;
      console.log(`[lfb] ${sig} received, shutting down`);
      close().then(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((e) => { console.error('[lfb] failed to start:', e.message); process.exit(1); });
}

module.exports = { start };
