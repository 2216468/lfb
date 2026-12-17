# LFB: Lightweight Funny Browser

A self-hosted, browser-based web proxy with a polished dark UI. Run it on a server you control,
open it in any modern browser, and browse approved sites through it. Nothing to install on the client.

- **Zero npm dependencies.** Node.js 20+ standard library only (`http`, `https`, `tls`, `zlib`, `dns`, `crypto`).
- **About 60–70 MB RSS** in use, one process, no background workers or databases.
- Authentication, destination allowlists, SSRF and DNS-rebinding protection, rate limiting, bandwidth caps,
  a response cache, an admin dashboard, and 44 automated tests.

---

## 1. Architecture

```
                 HTTPS                      ┌───────────────────── LFB (one Node process) ─────────────────────┐
  Browser  ─────────────►  Caddy/nginx ───► │  Host check → security headers → router                          │
  (shell UI)             (or native TLS)    │                                                                   │
                                            │  /, /admin, /static/*  in-memory assets (brotli/gzip, ETag)       │
                                            │  /api/*                cookie session + CSRF token + Origin check │
                                            │  /p/<token>/<scheme>/<host>/<path>   ← the proxy                  │
                                            │     1. token → session         5. pooled keep-alive agent         │
                                            │     2. rate limit (per session) 6. server-side cookie jar         │
                                            │     3. URL policy + allowlist   7. rewrite HTML/CSS or stream     │
                                            │     4. DNS resolve → reject      8. LRU cache (public assets)     │
                                            │        private IPs → PIN IP     9. bandwidth throttle → client   │
                                            └───────────────────────────────────────────────────────────────────┘
```

### Why Node.js, compared with Go and Rust

| | Node.js 22 | Go | Rust |
|---|---|---|---|
| Fit for an I/O-bound proxy | Excellent (event loop) | Excellent (goroutines) | Excellent (tokio) |
| Third-party dependencies needed | **None** | Few (`x/net/html`) | Many (tokio, hyper, rustls…) |
| Deploy | copy folder, `node server/index.js` | single binary | single binary, slow builds |
| Auditability and iteration | high | high | lower |

A proxy spends almost all its time waiting on sockets, so raw CPU speed matters less than per-connection
overhead and simplicity. Node's built-in HTTP stack already provides connection pooling, TLS, streaming and
compression with no dependencies, so there is no supply chain to audit. Go would be a close second.

### How proxying works

Pages are loaded in an `<iframe>` from `/p/<token>/https/example.com/path?query`. Because the real path stays
a real path, the browser resolves ordinary relative links by itself. LFB rewrites only absolute and
root-relative URLs (in HTML attributes, `srcset`, inline styles, `<style>` and CSS files, `meta refresh` and
`Location` headers). A small shim script is injected so that URLs created by JavaScript (`fetch`, XHR,
`history.pushState`, `img.src = …`, DOM insertions) also stay inside the proxy. The shim also reports the
current URL to the shell's address bar.

### Isolation model (important)

Proxied pages are served with `Content-Security-Policy: sandbox allow-scripts …` (and the iframe carries the
same `sandbox` attribute) **without `allow-same-origin`**. Page scripts therefore run with an *opaque origin*:

- they cannot read the app's cookies or storage, reach `/api/*` as the user, or touch the parent window
  (this was verified in a real browser during development);
- `default-src` confines all their network traffic to the LFB origin, so nothing leaks around the proxy;
- the proxy authenticates with a per-session **proxy token** in the URL, because opaque-origin requests cannot
  carry the `SameSite=Strict` session cookie. The token grants proxy access only, never the API, and it dies
  with the session;
- upstream `Set-Cookie` headers are kept in a **server-side cookie jar** per session. Sites can never set
  cookies on the LFB origin, and different users' site logins are isolated.

---

## 2. Features

**Browser UI:** central address/search bar with suggestions from bookmarks and history; back, forward,
reload/stop and home buttons; loading bar; bookmark star; bookmarks, recent-activity and settings panel;
start page with tiles; live connection status (round-trip time, HTTPS indicator); keyboard shortcuts
(`/` or `Ctrl/Cmd+K` focus the address bar, `Alt+←/→` back and forward, `Esc` closes the panel); responsive
layout for mobile.

**Admin dashboard (`/admin`):** live stats (requests, data served, p50/p95 upstream latency, cache hit rate,
blocked and rate-limited counts, memory, CPU); user management (add, role, disable, reset password, delete);
active sessions with revoke; destination policy editor (allowlist/open mode, denylist, rate limits,
bandwidth cap, search engine) that applies instantly; security and activity log; cache flush.

**Backend:** async streaming I/O; keep-alive connection pools (`maxSockets`, `maxFreeSockets`, LIFO);
HTTP and HTTPS upstreams with certificate verification and TLS 1.2+; connect, overall and idle timeouts;
gzip/deflate/brotli decoding and brotli/gzip re-compression of rewritten pages; a byte-bounded LRU cache
for public assets (respects `Cache-Control`, never caches anything personalised, supports `304`);
per-session token-bucket bandwidth limits; request body limits.

**Security:**

| Threat | Mitigation |
|---|---|
| Unauthorised use | scrypt password hashes, server-side sessions (idle + absolute expiry, per-user cap), login rate limiting per IP and per username, constant-time comparisons, no username enumeration via timing |
| Session theft | `HttpOnly; SameSite=Strict; Secure` cookie with `__Host-` prefix on HTTPS; session rotated at login; password change signs out other sessions |
| CSRF | `X-CSRF-Token` on every state-changing call, plus `Origin`/`Sec-Fetch-Site` checks and a required JSON content type |
| SSRF | http/https only, no URL credentials, port allowlist, blocks every private, loopback, link-local, CGNAT, multicast and reserved IPv4/IPv6 range (including IPv4-mapped, NAT64 and 6to4 forms), internal TLDs (`.local`, `.internal`, …), allowlist/denylist |
| DNS rebinding (upstream) | hostname resolved once, **every** address validated, and the validated IP pinned into the socket via a custom `lookup`; redirects are never followed server-side, so each hop is revalidated |
| DNS rebinding (the app) | `Host` header must match `allowedHosts`, otherwise `421` |
| Hostile pages | opaque-origin sandbox (see above); upstream CSP, `X-Frame-Options`, `Clear-Site-Data`, HSTS, `Set-Cookie` and `Link` headers stripped; SRI and `nonce` attributes removed |
| Abuse and DoS | token-bucket rate limits (bounded memory), bandwidth caps, body and rewrite size limits, timeouts, slowloris protection (`headersTimeout`) |
| App XSS | strict CSP on the shell (`script-src 'self'`, no inline script), all dynamic text via `textContent` |
| Remote desktop (optional) | desktop services listen on `127.0.0.1` inside the container only; `/desktop/` and its WebSocket need a live session with access, WebSockets must come from the LFB origin, the LFB cookie is never forwarded, and open connections close when the session ends or loses access |

---

## 3. Quick start (local test)

```bash
git clone <your-copy> lfb && cd lfb      # or copy the folder
node server/index.js                     # Node 20+; no npm install needed
```

On first run LFB creates an `admin` account and prints a random password (set `LFB_ADMIN_PASSWORD` beforehand
to choose it). Open <http://localhost:8080>, sign in, then change the password under **Settings**.

Run the tests:

```bash
npm test
```

---

## 4. Configuration

Copy `config.example.json` to `config.json` (or point `LFB_CONFIG` at another path). Every key is optional and
falls back to the defaults in `server/config.js`.

| Key | Meaning |
|---|---|
| `host`, `port` | Listen address. Use `127.0.0.1` behind a reverse proxy |
| `allowedHosts` | Host names the app answers to (DNS-rebinding protection). **Set this to your domain** |
| `trustProxy` | Honour `X-Forwarded-For` and `X-Forwarded-Proto`. Enable only behind your own reverse proxy |
| `tls.enabled`, `tls.certFile`, `tls.keyFile` | Native HTTPS. Certificates are hot-reloaded when the file changes |
| `tls.redirectHttpPort` | Also listen on this port and 308-redirect to HTTPS (for example `80`) |
| `session.*` | Idle timeout, absolute lifetime, max sessions per user |
| `limits.*` | Upstream timeouts, max rewritable page size, upload limit, socket pool sizes |
| `cache.*` | Response cache size limits and maximum TTL |
| `security.allowedPorts` | Upstream ports that may be contacted |
| `security.allowPrivateNetworks` | **Keep `false`.** Only for testing against a LAN service you trust |
| `security.loginRateLimit` | Sign-in attempts burst and refill per minute |
| `runtime.*` | Defaults for settings editable in the admin dashboard (stored in `data/settings.json`) |

Environment overrides: `LFB_CONFIG`, `LFB_HOST`, `LFB_PORT`, `LFB_ALLOWED_HOSTS` (comma-separated),
`LFB_TRUST_PROXY`, `LFB_DATA_DIR`, `LFB_TLS_CERT` + `LFB_TLS_KEY`, `LFB_DESTINATION_MODE`,
`LFB_ADMIN_PASSWORD` (first run only), `LFB_DEMO` (offline demo mode — see [DEMO.md](DEMO.md)).

**Offline demo mode:** set `LFB_DEMO=1` and LFB serves a set of built-in `*.demo` sites
(`home.demo`, `wiki.demo`, `news.demo`) from bundled fixtures, with no network. Everything
else — login, the real rewrite/sandbox pipeline, diagnostics — runs normally. See
[DEMO.md](DEMO.md) for the full runbook.

State lives in `dataDir` (default `./data`): `users.json`, `settings.json`, `userdata.json`. Files are
written atomically with mode `0600`. Sessions are in memory, so a restart signs everyone out.

### User management from the shell

```bash
node server/cli.js add alice user      # prompts for a password
```

```bash
node server/cli.js passwd alice
```

```bash
node server/cli.js role alice admin
```

```bash
node server/cli.js list
```

Restart the service after using the CLI while it's running.

---

## 5. Deployment on your own server

You need a Linux server with Node.js 20+ and a domain name pointing at it (`browse.example.com` below).

### Option 0: free hosting, nothing to install (Render)

Everything happens in the browser:

1. Put this project in a GitHub repository. (Phone-friendly steps: see `DEPLOY.md`.)
2. Sign in at <https://render.com> with GitHub → **New → Blueprint** → choose the repository. Render reads
   `render.yaml`.
3. When asked, enter `LFB_ADMIN_PASSWORD` (10+ characters). This is your `admin` password.
4. After about two minutes the site is live at `https://<name>.onrender.com`. HTTPS is automatic, and the
   domain is allowed automatically via `RENDER_EXTERNAL_HOSTNAME`.

Free-plan limits: the service sleeps after ~15 minutes idle (first visit then takes ~1 minute), and the
disk is temporary, so bookmarks, history and dashboard settings reset on restart. To keep "open" destination
mode across restarts, add the environment variable `LFB_DESTINATION_MODE=open`. Check the host's
acceptable-use policy; some free hosts restrict proxy services. Other hosts work too (Railway, Koyeb,
Fly.io): set the start command `node server/index.js` plus `LFB_ALLOWED_HOSTS=<your domain>`,
`LFB_TRUST_PROXY=1` and `LFB_ADMIN_PASSWORD`. LFB reads the platform's `PORT` automatically.

### Option A (recommended): systemd + Caddy for automatic HTTPS

```bash
sudo useradd --system --home /opt/lfb --shell /usr/sbin/nologin lfb
```

```bash
sudo mkdir -p /opt/lfb /etc/lfb && sudo cp -r server public package.json /opt/lfb/
```

```bash
sudo cp config.example.json /etc/lfb/config.json && sudo nano /etc/lfb/config.json
```

In `config.json` set `"host": "127.0.0.1"`, `"trustProxy": true` and `"allowedHosts": ["browse.example.com"]`,
and adjust the allowlist. Then:

```bash
sudo cp deploy/lfb.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now lfb
```

```bash
sudo journalctl -u lfb -n 30     # shows the first-run admin password
```

Install Caddy (<https://caddyserver.com/docs/install>), then:

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo nano /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

Caddy obtains and renews the Let's Encrypt certificate automatically. Open `https://browse.example.com`.
An nginx + certbot equivalent is in `deploy/nginx.conf`.

### Option B: native TLS (no reverse proxy)

```bash
sudo certbot certonly --standalone -d browse.example.com
```

In `config.json` set `"host": "0.0.0.0"`, `"port": 443`, `"tls": {"enabled": true, "certFile": ".../fullchain.pem",
"keyFile": ".../privkey.pem", "redirectHttpPort": 80}`. In `lfb.service`, uncomment the
`CAP_NET_BIND_SERVICE` lines and `ReadOnlyPaths=/etc/letsencrypt`. Make the certificate readable by the `lfb`
user, for example with a certbot deploy hook that copies it to `/etc/lfb/`. Renewed certificates are picked up
without a restart.

### Option C: Docker

```bash
docker build -t lfb .
```

```bash
docker run -d --name lfb -p 127.0.0.1:8080:8080 -v lfb-data:/data -v $PWD/config.json:/app/config.json:ro -e LFB_ALLOWED_HOSTS=browse.example.com -e LFB_TRUST_PROXY=1 lfb
```

Put Caddy or nginx in front for HTTPS as in option A. To see the first-run password, run `docker logs lfb`.

### Firewall

Expose only 80/443 (`sudo ufw allow 80,443/tcp`). When using a reverse proxy, keep LFB bound to `127.0.0.1`.

---

### Remote desktop (optional)

`Dockerfile.desktop` builds LFB plus a full Linux desktop that opens in a browser tab: a virtual
screen with a VNC server (TigerVNC), the Fluxbox window manager, Firefox and a terminal, and noVNC.
The desktop services listen on `127.0.0.1` inside the container. People reach the desktop only through
LFB at `/desktop/`, which requires signing in. Signed-in users with access see a **desktop** button
in the toolbar and on the start page.

```
docker build -f Dockerfile.desktop -t lfb-desktop .
docker run -p 8080:8080 -e LFB_ADMIN_PASSWORD='choose-a-long-one' -v lfb-data:/data lfb-desktop
```

| Variable | Default | Meaning |
|---|---|---|
| `LFB_DESKTOP_URL` | set by the image | noVNC/websockify service to forward to; empty turns the feature off |
| `LFB_DESKTOP_ACCESS` | `admin` | `admin` = admins only, `all` = every signed-in user |
| `LFB_DESKTOP_AUTOSTART` | `firefox-esr` | program opened at start; `none` saves memory |
| `LFB_DESKTOP_GEOMETRY` | `1280x800` | starting screen size (the tab resizes it once connected) |

Things to know:

- **There is one desktop, shared by everyone who can open it.** They see the same screen, mouse
  and open windows, so keep `LFB_DESKTOP_ACCESS=admin` unless you trust every user.
- **Firefox inside the desktop is not filtered by LFB.** The allowlist, denylist and private-network
  blocking apply to the LFB browser, not to programs on the desktop, which can reach anything the
  container can.
- **Memory:** about 200–300 MB before Firefox opens (measured); Firefox adds a few hundred MB more, depending on tabs.
- Behind nginx, use the `/desktop/` block in `deploy/nginx.conf` (WebSocket headers). Caddy needs
  nothing extra.

---

## 6. Operating notes and limits

- **Compatibility:** server-rendered and moderately dynamic sites work well (Wikipedia, docs, news,
  DuckDuckGo HTML, forums). Heavy single-page apps can break. The sandbox deliberately denies pages
  `localStorage`, `document.cookie` and service workers, and WebSockets are not proxied. This trades some
  compatibility for strong isolation.
- **Allowlist mode is the default.** "Open" mode lets users reach any public site. SSRF protections still
  apply, but you become an open relay for your users, so keep accounts limited to people you trust.
- Only proxy sites you are permitted to access, and respect their terms of service.
- **Resources:** the main memory knobs are `cache.maxBytes` (64 MB default) and `limits.maxRewriteBytes`
  (8 MB per HTML/CSS page being rewritten). Everything else is streamed.

---

## 7. Project layout

```
server/
  index.js      entry: HTTP/HTTPS listeners, redirect server, cert hot-reload, graceful shutdown
  app.js        wiring, Host check, security headers, routing, CSRF/Origin checks, errors
  api.js        JSON API: auth, bookmarks, history, prefs, admin
  proxy.js      proxy pipeline: policy → pinned upstream → rewrite/cache/stream → throttle
  rewrite.js    HTML/CSS URL rewriter and the in-page shim
  netguard.js   URL policy, IP classification, DNS validation and pinning
  auth.js       scrypt, users, sessions, cookies
  ratelimit.js  token buckets, bounded rate limiter, bandwidth throttle stream
  cache.js      byte-bounded LRU and shared-cacheability rules
  cookiejar.js  per-session upstream cookie jar
  static.js     preloaded, pre-compressed, content-hashed static assets
  store.js      atomic JSON persistence
  stats.js      counters, latency percentiles, event log
  config.js     defaults ← config.json ← env
  cli.js        user management CLI
  desktop.js    remote desktop gateway: /desktop/* and its WebSocket, sign-in required
public/         index.html, admin.html, app.js, admin.js, app.css, favicon.svg
test/           unit + end-to-end tests (node:test)
deploy/         systemd unit, Caddyfile, nginx config; desktop/ = start script and Fluxbox menu
Dockerfile.desktop   LFB + remote desktop image
```
