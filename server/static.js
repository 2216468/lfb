'use strict';
// Static assets are read once at startup, pre-compressed (brotli + gzip) and served
// from memory. HTML pages reference assets as /static/<file>?v=<hash>, so the
// assets themselves can be cached as immutable; pages revalidate via ETag.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8'
};

function prepare(buf, type) {
  const etag = '"' + crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 22) + '"';
  const compressible = /text|javascript|json|svg/.test(type) && buf.length > 512;
  return {
    type, etag, raw: buf,
    br: compressible ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }) : null,
    gz: compressible ? zlib.gzipSync(buf, { level: 9 }) : null
  };
}

class StaticFiles {
  constructor(dir) {
    this.files = new Map();
    const names = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile());
    const versions = {};
    // Assets first, so HTML can embed their content hashes.
    for (const f of names.filter((n) => !n.endsWith('.html'))) {
      const entry = prepare(fs.readFileSync(path.join(dir, f)), TYPES[path.extname(f)] || 'application/octet-stream');
      this.files.set(f, entry);
      versions[f] = entry.etag.slice(1, 11);
    }
    for (const f of names.filter((n) => n.endsWith('.html'))) {
      const html = fs.readFileSync(path.join(dir, f), 'utf8')
        .replace(/\/static\/([\w.-]+)\?v=VERSION/g, (_m, name) => `/static/${name}?v=${versions[name] || '0'}`);
      this.files.set(f, prepare(Buffer.from(html), TYPES['.html']));
    }
  }

  serve(req, res, name, { immutable = false, headers = {} } = {}) {
    const f = this.files.get(name);
    if (!f) return false;
    const h = {
      'Content-Type': f.type, ETag: f.etag, Vary: 'Accept-Encoding',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...headers
    };
    if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h); res.end(); return true; }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = f.raw;
    if (f.br && /\bbr\b/.test(ae)) { body = f.br; h['Content-Encoding'] = 'br'; }
    else if (f.gz && /\bgzip\b/.test(ae)) { body = f.gz; h['Content-Encoding'] = 'gzip'; }
    h['Content-Length'] = body.length;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
}

module.exports = { StaticFiles };
