'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toProxy, fromProxyPath, rewriteUrl, rewriteCss, rewriteHtml, rewriteSrcset } = require('../server/rewrite');

const P = '/p/TOKENTOKEN';
const opts = { prefix: P, appOrigin: 'https://lfb.test' };
const strip = (html) => html.replace(/<script>\(function\(\)\{"use strict";[\s\S]*?<\/script>/, '[SHIM]');

test('toProxy / fromProxyPath round-trip', () => {
  for (const u of ['https://example.com/', 'http://example.com:8080/a/b?c=1&d=2', 'https://[2001:db8::1]/x', 'https://ex.com/%E2%9C%93?q=%20']) {
    const p = toProxy(P, u);
    const back = fromProxyPath(p.slice(P.length).split('?')[0], p.includes('?') ? '?' + p.split('?')[1] : '');
    assert.equal(back.href, new URL(u).href, u);
  }
  assert.equal(fromProxyPath('/ftp/x.com/'), null);
  assert.equal(fromProxyPath('/https/'), null);
  assert.equal(fromProxyPath('/https/exa mple.com/'), null);
});

test('rewriteUrl resolves relative, root-relative, protocol-relative; skips special schemes', () => {
  const base = 'https://example.com/dir/page.html';
  assert.equal(rewriteUrl('/a.png', base, P), `${P}/https/example.com/a.png`);
  assert.equal(rewriteUrl('b.png', base, P), `${P}/https/example.com/dir/b.png`);
  assert.equal(rewriteUrl('//cdn.x.org/c.js', base, P), `${P}/https/cdn.x.org/c.js`);
  assert.equal(rewriteUrl('http://other.org/?q=1#h', base, P), `${P}/http/other.org/?q=1#h`);
  for (const v of ['#top', 'data:image/png;base64,AA', 'javascript:void(0)', 'mailto:a@b.c', 'blob:x', '']) assert.equal(rewriteUrl(v, base, P), v);
  assert.equal(rewriteUrl(`${P}/https/example.com/x`, base, P), `${P}/https/example.com/x`);
});

test('rewriteSrcset', () => {
  assert.equal(rewriteSrcset('/a.png 1x, b.png 2x', 'https://e.com/d/', P), `${P}/https/e.com/a.png 1x, ${P}/https/e.com/d/b.png 2x`);
});

test('rewriteCss handles url() forms and @import', () => {
  const css = `a{background:url(/x.png)} b{background:url('y.png')} c{background:url("http://o.org/z.png")} @import "/i.css"; d{background:url(data:image/png;base64,AA)}`;
  const out = rewriteCss(css, 'https://e.com/s/main.css', P);
  assert.match(out, new RegExp(`url\\("${P}/https/e.com/x.png"\\)`));
  assert.match(out, new RegExp(`url\\("${P}/https/e.com/s/y.png"\\)`));
  assert.match(out, new RegExp(`url\\("${P}/http/o.org/z.png"\\)`));
  assert.match(out, new RegExp(`@import "${P}/https/e.com/i.css"`));
  assert.match(out, /url\("data:image\/png;base64,AA"\)/);
});

test('rewriteHtml rewrites URL attributes, drops CSP meta/integrity, fixes targets', () => {
  const html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>T &amp; U</title>
<link rel=stylesheet href="/s.css" integrity="sha384-x" crossorigin="anonymous"></head>
<body><a href="/a?x=1&amp;y=2" target="_blank">A</a><img src=//cdn.org/i.png srcset="/1.png 1x, /2.png 2x" alt='q'>
<form action="/f" method=post></form><div style="background:url(/bg.png)"></div><meta http-equiv="refresh" content="0; url=/next"></body></html>`;
  const { html: out, title } = rewriteHtml(html, 'https://e.com/p', opts);
  const s = strip(out);
  assert.equal(title, 'T & U');
  assert.ok(!s.includes('Content-Security-Policy'));
  assert.ok(!s.includes('integrity') && !s.includes('crossorigin'));
  assert.ok(s.includes(`href="${P}/https/e.com/s.css"`));
  assert.ok(s.includes(`href="${P}/https/e.com/a?x=1&amp;y=2"`), 'entities decoded then re-encoded');
  assert.ok(s.includes('target="_self"'));
  assert.ok(s.includes(`src="${P}/https/cdn.org/i.png"`));
  assert.ok(s.includes(`srcset="${P}/https/e.com/1.png 1x, ${P}/https/e.com/2.png 2x"`));
  assert.ok(s.includes(`action="${P}/https/e.com/f"`));
  assert.ok(s.includes(`url(&quot;${P}/https/e.com/bg.png&quot;)`));
  assert.ok(s.includes(`url=${P}/https/e.com/next`));
  assert.ok(s.includes('alt="q"'));
  assert.equal((out.match(/use strict/g) || []).length, 1, 'shim injected exactly once');
  assert.ok(s.startsWith('<!DOCTYPE html><html><head>[SHIM]'), 'shim is first in <head>');
});

test('rewriteHtml leaves script bodies and comments alone, rewrites <style>', () => {
  const html = `<head></head><!-- <img src="/c.png"> --><script>var s = "<a href='/x'>"; if (a < b) {}</script><style>p{background:url(/s.png)}</style>`;
  const s = strip(rewriteHtml(html, 'https://e.com/', opts).html);
  assert.ok(s.includes(`<!-- <img src="/c.png"> -->`));
  assert.ok(s.includes(`var s = "<a href='/x'>"; if (a < b) {}`));
  assert.ok(s.includes(`url("${P}/https/e.com/s.png")`));
});

test('rewriteHtml honours <base href>', () => {
  const s = strip(rewriteHtml('<head><base href="https://cdn.e.com/assets/"></head><img src="i.png">', 'https://e.com/page', opts).html);
  assert.ok(s.includes(`<base href="${P}/https/cdn.e.com/assets/">`));
  assert.ok(s.includes(`src="${P}/https/cdn.e.com/assets/i.png"`));
});

test('rewriteHtml injects shim without <head> and survives malformed markup', () => {
  const out = rewriteHtml('<p>hi <b>there< / x <img src="/a.png" <div', 'https://e.com/', opts).html;
  assert.ok(out.startsWith('<script>'));
  assert.ok(out.includes('hi'));
});

test('rewriteHtml preserves non-ASCII bytes when processed as latin1', () => {
  const src = Buffer.from('<head></head><p>héllo ✓ 日本</p><a href="/ü">x</a>', 'utf8').toString('latin1');
  const out = Buffer.from(rewriteHtml(src, 'https://e.com/', opts).html, 'latin1').toString('utf8');
  assert.ok(out.includes('héllo ✓ 日本'));
  assert.ok(out.includes(`href="${P}/https/e.com/%C3%BC"`));
});

test('shim config cannot break out of the script element', () => {
  const out = rewriteHtml('<head></head>', 'https://e.com/', { prefix: P, appOrigin: 'https://x</script><script>alert(1)' }).html;
  assert.ok(!out.includes('</script><script>alert(1)'));
});
