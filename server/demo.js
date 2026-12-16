'use strict';
// Offline demo fixtures.
//
// When demo mode is on (config.demo / LFB_DEMO=1), requests for any host under the
// reserved-looking `.demo` suffix are answered from the bundled pages below instead of
// the network. Nothing leaves the machine, so the full app — login, dashboard, the real
// HTML-rewriting proxy pipeline, the sandbox, history and the origin-labelled diagnostics
// — can be demonstrated with no internet at all. Every page is clearly marked SIMULATED.
//
// Links between fixtures use absolute `http://<host>.demo/...` URLs on purpose, so you can
// watch the proxy rewrite them into `/p/<token>/...` links; a relative fetch on the news
// page exercises the injected shim, also fully offline.

const BANNER = '<div style="position:sticky;top:0;z-index:9;background:#3a2a00;color:#ffd479;' +
  'font:600 13px/1.4 system-ui,sans-serif;padding:8px 14px;border-bottom:1px solid #6b5100">' +
  '\u25CF OFFLINE DEMO \u2014 this page is simulated. No network request left this computer.</div>';

const CSS = 'body{margin:0;background:#0f131a;color:#e6e9ef;font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}' +
  'main{max-width:720px;margin:0 auto;padding:28px 20px 60px}a{color:#7aa2ff}h1{font-size:28px;margin:.2em 0}' +
  'h2{font-size:20px;margin:1.4em 0 .3em}nav a{margin-right:16px}.card{background:#161b24;border:1px solid #232a37;' +
  'border-radius:12px;padding:16px 18px;margin:14px 0}.muted{color:#9aa3b2}.logo{font-weight:800;letter-spacing:-1px;' +
  'font-size:22px}button{font:inherit;background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer}';

function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
    `<style>${CSS}</style></head><body>${BANNER}<main>${body}</main></body></html>`;
}

// host + path  ->  { status, contentType, body }
const PAGES = {
  'home.demo/': () => page('Demo Portal', `
    <div class="logo">\u25C8 demo.portal</div>
    <h1>Welcome to the LFB offline demo</h1>
    <p class="muted">These sites are fixtures served by LFB itself. Click around \u2014 every page is
    fetched through the real proxy pipeline, rewritten, and shown in the sandbox, with nothing
    touching the internet.</p>
    <div class="card"><h2>Explore</h2>
      <nav><a href="http://wiki.demo/">Demo Encyclopedia</a>
      <a href="http://news.demo/">Demo News</a></nav></div>
    <div class="card"><h2>Try the diagnostics</h2>
      <p>Type a site that isn't in the demo set \u2014 say <code>nope.demo</code> \u2014 in the address bar.
      You'll get LFB's own "Blocked by: LFB" page.</p></div>`),

  'wiki.demo/': () => page('Demo Encyclopedia', `
    <div class="logo">\u25C8 wiki.demo</div>
    <h1>Demo Encyclopedia</h1>
    <p>A simulated reference site. <a href="http://home.demo/">\u2190 Portal</a></p>
    <div class="card"><h2>Featured article</h2>
      <p><a href="http://wiki.demo/lfb">Lightweight Funny Browser</a> \u2014 a self-hosted,
      zero-dependency web proxy.</p></div>
    <h2>Did you know\u2026</h2>
    <ul><li>LFB resolves each host once and <b>pins the address into the socket</b>, so DNS
    rebinding can't redirect it to an internal IP.</li>
    <li>Proxied pages run on an <b>opaque origin</b>, isolated from the app.</li></ul>`),

  'wiki.demo/lfb': () => page('Lightweight Funny Browser \u2014 Demo Encyclopedia', `
    <div class="logo">\u25C8 wiki.demo</div>
    <h1>Lightweight Funny Browser</h1>
    <p class="muted"><a href="http://wiki.demo/">\u2190 Demo Encyclopedia</a></p>
    <p><b>LFB</b> is a self-hosted web browser built on Node.js core modules, with no npm
    dependencies. The frontend and backend ship in one container.</p>
    <h2>Security</h2>
    <p>SSRF and DNS-rebinding protection, a per-session cookie jar, scrypt passwords, CSRF
    and Origin checks, token-bucket rate limits, and an opaque-origin sandbox.</p>
    <h2>Diagnostics</h2>
    <p>Every proxy error is labelled by origin \u2014 LFB, the upstream site, or the request \u2014
    via <code>X-LFB-Error-Origin</code> headers.</p>`),

  'news.demo/': () => page('Demo News', `
    <div class="logo">\u25C8 news.demo</div>
    <h1>Demo News</h1>
    <p class="muted">Simulated headlines. <a href="http://home.demo/">\u2190 Portal</a></p>
    <div class="card"><a href="http://news.demo/story"><b>Local developer ships a web proxy with real isolation</b></a>
      <p class="muted">Judges reportedly impressed by socket-level DNS pinning.</p></div>
    <div class="card"><b>Zero-dependency apps on the rise</b>
      <p class="muted">Core modules only, smaller images, faster builds.</p></div>`),

  'news.demo/story': () => page('Local developer ships a web proxy \u2014 Demo News', `
    <div class="logo">\u25C8 news.demo</div>
    <h1>Local developer ships a web proxy with real isolation</h1>
    <p class="muted"><a href="http://news.demo/">\u2190 Demo News</a></p>
    <p>The project, LFB, renders every page inside a sandboxed iframe on an opaque origin.</p>
    <div class="card"><button id="more">Load related (via fetch)</button>
      <div id="out" class="muted"></div></div>
    <script>
      document.getElementById('more').addEventListener('click', async () => {
        // Relative fetch: resolves against this proxied page and is served by the same
        // offline fixture layer. Demonstrates the injected shim with no network.
        const r = await fetch('more');
        const d = await r.json();
        document.getElementById('out').innerHTML =
          '<ul>' + d.items.map(function(i){return '<li>'+i+'</li>';}).join('') + '</ul>';
      });
    </script>`),

  'news.demo/more': () => ({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ items: [
      'Opaque-origin sandboxing explained',
      'Why connection pooling matters for a proxy',
      'Token-bucket rate limiting in 20 lines'
    ] })
  })
};

function isDemoHost(hostname) {
  return /(^|\.)demo$/.test(String(hostname || '').toLowerCase());
}

// Returns { status, contentType, body } for a demo URL, or null if there is no fixture.
function demoFixture(target) {
  const host = String(target.hostname || '').toLowerCase();
  let path = target.pathname || '/';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  const entry = PAGES[host + path] || (path === '/' ? PAGES[host + '/'] : null);
  if (!entry) return null;
  const out = entry();
  if (typeof out === 'string') return { status: 200, contentType: 'text/html; charset=utf-8', body: out };
  return out;
}

module.exports = { isDemoHost, demoFixture };
