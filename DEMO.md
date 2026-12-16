# LFB — Offline hackathon demo

Run the **whole app on your own computer with no internet at all.** No hotspot, no
Northflank, no venue Wi-Fi, no filter in the path — because nothing leaves the machine.
The real server, login, dashboard, proxy rewriting, sandbox, history and diagnostics all
run; the web pages come from **built-in fixtures** under `*.demo`, clearly marked SIMULATED.

## One prerequisite

A computer **you control** with **Node.js 20+** installed. That's it.

- **No `npm install`** — LFB has zero dependencies. Just Node + this repo.
- No internet needed to start it or to run the demo.
- Check Node: `node --version` → should be v20 or higher.

If you can't install Node on the machine you'll present from, a truly offline demo isn't
possible on that machine — ask the organizers for a laptop you can control, or run it on
your own. (Running demo mode on Northflank won't help here: you'd still have to reach it
over the filtered network, which is the thing we're routing around nothing to avoid.)

## Start it (offline)

From the project folder:

```bash
LFB_DEMO=1 LFB_ADMIN_PASSWORD=pick-a-good-one LFB_HOST=127.0.0.1 LFB_PORT=8080 node server/index.js
```

On Windows PowerShell:

```powershell
$env:LFB_DEMO=1; $env:LFB_ADMIN_PASSWORD="pick-a-good-one"; $env:LFB_HOST="127.0.0.1"; $env:LFB_PORT="8080"; node server/index.js
```

Then open **http://localhost:8080** and sign in as `admin` with the password you set.

## Stop it

Press **Ctrl+C** in that terminal. Data lives in `./data` (or `LFB_DATA_DIR`); delete it
to reset the demo to a clean state.

## What's in the offline demo

Type these in the address bar, or use the buttons on the start page:

| Address | Shows |
|---|---|
| `home.demo` | Portal linking to the other demo sites |
| `wiki.demo` | A fake encyclopedia; click through to `wiki.demo/lfb` |
| `news.demo` | Fake headlines; `news.demo/story` has a **fetch** button (shim demo) |
| `nope.demo` (or any undefined `.demo`) | LFB's own **"Blocked by: LFB"** diagnostics page |

Every fixture carries a yellow **OFFLINE DEMO — simulated** banner, so it's always clear
the content isn't live.

## The 2-minute script

1. **Hook (0:00–0:20).** Show the start page. "LFB is a self-hosted web browser. One Node
   process, **zero npm dependencies**, frontend and backend in one container."
2. **It works (0:20–0:45).** Click `wiki.demo`. "Every page is fetched by the server,
   rewritten, and rendered in a **sandboxed, opaque-origin iframe** — proxied scripts run
   but can't touch the app's cookies, storage or API." Click through to the LFB article.
3. **Security (0:45–1:15) — your strongest 30s.** Open Admin dashboard. "Real SSRF and
   DNS-rebinding protection: the host is resolved once and the address is **pinned into the
   socket**, so a second DNS answer can't redirect to an internal IP. Private ranges,
   internal TLDs and odd ports are blocked."
4. **Diagnostics (1:15–1:40).** Type `nope.demo`. Point at **"Blocked by: LFB"**. "Every
   failure is labelled by origin — LFB vs the upstream site vs a bad request — over
   `X-LFB-Error-Origin` headers."
5. **Close (1:40–2:00).** "Node core modules only, 48 passing tests, builds from a
   Dockerfile, deploys with a git push. And this entire demo ran with no network."

That last line is a feature, not an apology — a self-contained demo is a strength.

## Likely judge questions

- *"How is this different from a VPN?"* — "Application-layer proxy with per-site policy and
  iframe isolation, not a network tunnel."
- *"Could a malicious site attack your server?"* — "SSRF socket-pinning and the opaque-origin
  sandbox prevent exactly that."
- *"Is the demo real or mocked?"* — "The **server, proxy and rewriting are 100% real** — you
  can see the links get rewritten to `/p/...`. Only the destination pages are local
  fixtures, so it runs offline. Point it at the internet and it browses live sites."

## Troubleshooting

| Problem | Fix |
|---|---|
| `node: command not found` | Node.js isn't installed on this machine |
| Port 8080 in use | change `LFB_PORT` to e.g. 8099, open that port |
| Login fails | password is whatever you set in `LFB_ADMIN_PASSWORD`; username is lowercase `admin` |
| A `.demo` page says "Blocked by: LFB" | that host has no fixture — use `home.demo`, `wiki.demo`, `news.demo` |
| Want live sites too | drop `LFB_DEMO=1`; then it browses the real web (needs internet + allowlist) |

## What this deliberately does NOT do

It does not route around any filter you don't control. It runs entirely on your own
machine, offline. That independence is what makes it reliable — and it's the honest story
to tell a judge.
