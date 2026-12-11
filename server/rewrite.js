'use strict';
// URL rewriting for proxied documents.
//
// Proxy URL shape:  /p/<token>/<scheme>/<host[:port]>/<path>?<query>
// Because the real path is kept as a real path, the browser resolves ordinary
// relative URLs ("img/a.png", "../x.css") correctly on its own. Only absolute and
// root-relative URLs need rewriting, plus a few special attributes.
//
// HTML is processed as latin1 so bytes round-trip unchanged whatever the page's
// charset; every character that matters to the tokenizer is ASCII.

const SKIP_SCHEME = /^(?:data|javascript|mailto|tel|sms|blob|about|chrome|intent|file):/i;

function toProxy(prefix, abs) {
  const u = abs instanceof URL ? abs : new URL(abs);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.href;
  return `${prefix}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
}

// "/https/example.com/a/b" + "?q" -> "https://example.com/a/b?q"; null if malformed.
function fromProxyPath(rest, search = '') {
  const m = /^\/(https?)\/([^/?#]+)(\/[^?#]*)?$/.exec(rest);
  if (!m) return null;
  try { return new URL(`${m[1]}://${m[2]}${m[3] || '/'}${search}`); } catch { return null; }
}

function latin1ToUtf8(s) {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(s) ? Buffer.from(s, 'latin1').toString('utf8') : s;
}

function rewriteUrl(value, base, prefix) {
  const v = value.trim();
  if (!v || v[0] === '#' || SKIP_SCHEME.test(v)) return value;
  if (v.startsWith(prefix + '/')) return value; // already proxied
  try { return toProxy(prefix, new URL(latin1ToUtf8(v), base)); } catch { return value; }
}

function rewriteSrcset(value, base, prefix) {
  return value.split(',').map((part) => {
    const m = /^(\s*)(\S+)(.*)$/s.exec(part);
    return m ? m[1] + rewriteUrl(m[2], base, prefix) + m[3] : part;
  }).join(',');
}

function rewriteCss(css, base, prefix) {
  return css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/gi, (all, d, s, u) => {
      const val = d ?? s ?? u ?? '';
      if (!val) return all;
      return `url("${rewriteUrl(val, base, prefix).replace(/"/g, '%22')}")`;
    })
    .replace(/@import\s+(["'])([^"']+)\1/gi, (_all, q, val) => `@import ${q}${rewriteUrl(val, base, prefix)}${q}`);
}

// ---- entity handling for attribute values ----
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (all, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : all;
    }
    const k = e.toLowerCase();
    return Object.hasOwn(NAMED, k) ? NAMED[k] : all;
  });
}
const encodeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'background', 'cite', 'data',
  'longdesc', 'manifest', 'icon', 'codebase', 'xlink:href', 'lowsrc', 'dynsrc']);
const DROP_ATTRS = new Set(['integrity', 'crossorigin', 'ping', 'nonce']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'iframe', 'noscript']);

// Parse attributes of a start tag body (text between tag name and '>').
function parseAttrs(src) {
  const attrs = [];
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    attrs.push({ name: m[1], value: hasVal ? (m[2] ?? m[3] ?? m[4]) : null });
  }
  return attrs;
}

function buildShim({ prefix, appOrigin }) {
  // Runs inside the sandboxed proxied page. Keeps dynamically created URLs inside the
  // proxy and reports navigation to the parent shell. Kept small and dependency-free.
  const cfg = JSON.stringify({ p: prefix, o: appOrigin }).replace(/</g, '\\u003c');
  return `<script>(function(){"use strict";var C=${cfg},P=C.p,O=C.o;
function real(){var m=/^\\/(https?)\\/([^/]+)(\\/[^?#]*)?/.exec(location.pathname.slice(P.length));return m?new URL(m[1]+"://"+m[2]+(m[3]||"/")+location.search+location.hash):null}
var R=real();
function px(u){try{if(u==null||u==="")return u;var s=String(u).trim();if(/^(data|javascript|mailto|tel|blob|about):/i.test(s)||s.charAt(0)==="#")return u;
var a=new URL(s,document.baseURI);if(a.protocol+"//"+a.host===O){if(a.pathname.indexOf(P+"/")===0)return a.href;if(!R)return u;a=new URL(a.pathname+a.search+a.hash,R)}
if(a.protocol!=="http:"&&a.protocol!=="https:")return u;return P+"/"+a.protocol.slice(0,-1)+"/"+a.host+a.pathname+a.search+a.hash}catch(e){return u}}
var of=window.fetch;if(of)window.fetch=function(i,o){try{if(i instanceof Request)i=new Request(px(i.url),i);else i=px(i)}catch(e){}return of.call(this,i,o)};
var xo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=px(u);return xo.apply(this,arguments)};
if(navigator.sendBeacon){var sb=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(u,d){return sb(px(u),d)}}
window.open=function(u){if(u)location.href=px(u);return window};
["pushState","replaceState"].forEach(function(k){var f=history[k];history[k]=function(s,t,u){if(u!=null)arguments[2]=px(u);var r=f.apply(this,arguments);R=real();nav();return r}});
[["HTMLImageElement","src"],["HTMLScriptElement","src"],["HTMLIFrameElement","src"],["HTMLSourceElement","src"],["HTMLMediaElement","src"],["HTMLLinkElement","href"],["HTMLAnchorElement","href"],["HTMLFormElement","action"],["HTMLEmbedElement","src"],["HTMLTrackElement","src"]].forEach(function(x){var c=window[x[0]];if(!c)return;var d=Object.getOwnPropertyDescriptor(c.prototype,x[1]);if(!d||!d.set)return;Object.defineProperty(c.prototype,x[1],{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){d.set.call(this,px(v))}})});
var sa=Element.prototype.setAttribute,A={src:1,href:1,action:1,formaction:1,poster:1,"xlink:href":1};
Element.prototype.setAttribute=function(n,v){var l=String(n).toLowerCase();if(A[l])v=px(v);else if(l==="srcset")v=ss(v);return sa.call(this,n,v)};
function ss(v){return String(v).split(",").map(function(p){var m=/^(\\s*)(\\S+)(.*)$/.exec(p);return m?m[1]+px(m[2])+m[3]:p}).join(",")}
function fix(el){if(el.nodeType!==1)return;["src","href","action","poster"].forEach(function(n){var v=el.getAttribute(n);if(v&&v.charAt(0)!=="#"){var w=px(v);if(w!==v)sa.call(el,n,w)}});var s=el.getAttribute("srcset");if(s){var t=ss(s);if(t!==s)sa.call(el,"srcset",t)}var tg=el.getAttribute("target");if(tg&&tg!=="_self")sa.call(el,"target","_self")}
new MutationObserver(function(ms){ms.forEach(function(m){m.addedNodes.forEach(function(n){if(n.nodeType===1){fix(n);if(n.querySelectorAll)n.querySelectorAll("[src],[href],[action],[srcset],[poster]").forEach(fix)}})})}).observe(document.documentElement,{childList:true,subtree:true});
function nav(){try{parent.postMessage({lfb:"nav",url:R?R.href:"",title:document.title||""},O)}catch(e){}}
addEventListener("DOMContentLoaded",nav);addEventListener("load",nav);addEventListener("popstate",function(){R=real();nav()});addEventListener("hashchange",function(){R=real();nav()});
})();</script>`;
}

// Rewrite an HTML document. Returns { html, title }.
function rewriteHtml(html, pageUrl, { prefix, appOrigin }) {
  let base = pageUrl;
  let out = '';
  let i = 0;
  let injected = false;
  let title = '';
  const shim = buildShim({ prefix, appOrigin });
  const n = html.length;
  let lower = null; // lazily computed lowercase copy for raw-text end-tag searches

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end < 0 ? n : end + 3;
      out += html.slice(lt, stop); i = stop; continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?' || html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 1);
      const stop = end < 0 ? n : end + 1;
      out += html.slice(lt, stop); i = stop; continue;
    }
    const nm = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!nm) { out += '<'; i = lt + 1; continue; }

    // Find the end of the tag, respecting quoted attribute values.
    let j = lt + nm[0].length, q = null;
    for (; j < n; j++) {
      const c = html[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const tag = nm[1].toLowerCase();
    let body = html.slice(lt + nm[0].length, j);
    const selfClose = body.endsWith('/');
    if (selfClose) body = body.slice(0, -1);
    i = Math.min(n, j + 1);

    const attrs = parseAttrs(body);
    const get = (a) => { const f = attrs.find((x) => x.name.toLowerCase() === a); return f ? f.value : null; };
    let drop = false;

    if (tag === 'base') {
      const h = get('href');
      if (h != null) { try { base = new URL(latin1ToUtf8(decodeEntities(h)), pageUrl).href; } catch { /* keep */ } }
    }
    if (tag === 'meta') {
      const he = (get('http-equiv') || '').toLowerCase();
      if (he === 'content-security-policy' || he === 'content-security-policy-report-only' || he === 'x-frame-options') drop = true;
    }

    let rebuilt = '';
    if (!drop) {
      rebuilt = '<' + nm[1];
      for (const a of attrs) {
        const ln = a.name.toLowerCase();
        if (DROP_ATTRS.has(ln)) continue;
        if (a.value === null) { rebuilt += ' ' + a.name; continue; }
        let v = decodeEntities(a.value);
        if (URL_ATTRS.has(ln)) v = rewriteUrl(v, base, prefix);
        else if (ln === 'srcset' || ln === 'imagesrcset') v = rewriteSrcset(v, base, prefix);
        else if (ln === 'style') v = rewriteCss(v, base, prefix);
        else if (ln === 'target' && (tag === 'a' || tag === 'form' || tag === 'area' || tag === 'base') && v.toLowerCase() !== '_self') v = '_self';
        else if (ln === 'content' && tag === 'meta' && (get('http-equiv') || '').toLowerCase() === 'refresh') {
          v = v.replace(/(url\s*=\s*['"]?)([^'"]+)/i, (_a, p1, u) => p1 + rewriteUrl(u, base, prefix));
        }
        rebuilt += ` ${a.name}="${encodeAttr(v)}"`;
      }
      rebuilt += selfClose ? '/>' : '>';
    }
    out += rebuilt;

    if (!injected && (tag === 'head' || tag === 'html')) {
      if (tag === 'head') { out += shim; injected = true; }
      else if (!/<head[\s>]/i.test(html.slice(i, i + 4096))) { out += shim; injected = true; }
    }

    if (RAW_TEXT.has(tag) && !selfClose) {
      if (lower === null) lower = html.toLowerCase();
      const close = lower.indexOf('</' + tag, i);
      const stop = close < 0 ? n : close;
      let content = html.slice(i, stop);
      if (tag === 'style') content = rewriteCss(content, base, prefix);
      if (tag === 'title' && !title) title = latin1ToUtf8(decodeEntities(content)).trim().slice(0, 300);
      out += content;
      i = stop;
    }
  }

  if (!injected) out = shim + out;
  return { html: out, title };
}

module.exports = { toProxy, fromProxyPath, rewriteUrl, rewriteSrcset, rewriteCss, rewriteHtml, decodeEntities, buildShim };
