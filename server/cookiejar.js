'use strict';
// Server-side cookie jar (one per session). Upstream cookies never reach the
// user's browser, so sites cannot set cookies on the proxy's own origin and
// different users' site logins stay isolated.

const MAX_COOKIES = 400;
const MAX_COOKIE_BYTES = 4096;

function domainMatch(host, domain) {
  return host === domain || (host.endsWith('.' + domain) && !/^\d+\.\d+\.\d+\.\d+$/.test(host));
}

function defaultPath(pathname) {
  if (!pathname.startsWith('/')) return '/';
  const i = pathname.lastIndexOf('/');
  return i <= 0 ? '/' : pathname.slice(0, i);
}

function pathMatch(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) return cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/';
  return false;
}

class CookieJar {
  constructor() { this.cookies = []; }

  setFromHeaders(setCookieHeaders, url, now = Date.now()) {
    for (const h of [].concat(setCookieHeaders || [])) this._set(h, url, now);
  }

  _set(header, url, now) {
    if (typeof header !== 'string' || header.length > MAX_COOKIE_BYTES) return;
    const [pair, ...attrParts] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq < 1) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const host = url.hostname.toLowerCase();
    const c = { name, value, domain: host, hostOnly: true, path: defaultPath(url.pathname), secure: false, expires: Infinity };

    for (const part of attrParts) {
      const i = part.indexOf('=');
      const k = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
      const v = i < 0 ? '' : part.slice(i + 1).trim();
      if (k === 'domain' && v) {
        const d = v.replace(/^\./, '').toLowerCase();
        if (!domainMatch(host, d) || !d.includes('.')) return; // reject foreign / TLD-wide cookies
        c.domain = d; c.hostOnly = false;
      } else if (k === 'path' && v.startsWith('/')) c.path = v;
      else if (k === 'secure') c.secure = true;
      else if (k === 'max-age') { const s = parseInt(v, 10); if (!Number.isNaN(s)) c.expires = now + s * 1000; }
      else if (k === 'expires' && c.expires === Infinity) { const t = Date.parse(v); if (!Number.isNaN(t)) c.expires = t; }
    }
    if (c.secure && url.protocol !== 'https:') return;
    if (name.startsWith('__Secure-') && !c.secure) return;
    if (name.startsWith('__Host-') && (!c.secure || !c.hostOnly || c.path !== '/')) return;

    this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
    if (c.expires > now) {
      this.cookies.push(c);
      if (this.cookies.length > MAX_COOKIES) this.cookies.shift();
    }
  }

  header(url, now = Date.now()) {
    const host = url.hostname.toLowerCase();
    this.cookies = this.cookies.filter((c) => c.expires > now);
    const list = this.cookies.filter((c) =>
      (c.hostOnly ? host === c.domain : domainMatch(host, c.domain)) &&
      pathMatch(url.pathname || '/', c.path) &&
      (!c.secure || url.protocol === 'https:'));
    list.sort((a, b) => b.path.length - a.path.length);
    return list.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  clear() { this.cookies = []; }
  get size() { return this.cookies.length; }
}

module.exports = { CookieJar };
