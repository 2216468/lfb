# LFB — Hackathon demo runbook

A demo that depends on **nothing you can't administer**: your own server (Northflank)
and your own network (a phone hotspot). No venue Wi-Fi, no filter, nothing to bypass.
A locked allowlist keeps the live demo on fast, reliable sites so it can't stall mid-pitch.

---

## Before you present

1. **Bring your own network.** Use your phone's 5G hotspot for the demo laptop/phone.
   The venue Wi-Fi is the one variable you don't control — skip it entirely.
2. **Warm the app.** Open your Northflank URL a minute before you go on, so the first
   request isn't a cold start. Sign in as `admin` once and leave the tab open.
3. **Lock the allowlist** (below). In Admin → Destination policy, confirm mode is
   **allowlist** with only the curated sites. This guarantees every click lands on a
   site that loads fast and won't surprise you.
4. **Have the fallback ready** (bottom of this file) in case the network dies.

## The 2-minute script (lead with the engineering, not the novelty)

1. **Open the URL, sign in.** "LFB is a self-hosted web browser. Zero dependencies,
   one Node process, frontend and backend in one container."
2. **Browse an allowlisted site** (e.g. Wikipedia). "Every page is fetched server-side,
   rewritten, and rendered inside a sandboxed, opaque-origin iframe — proxied scripts
   run but can't touch the app's cookies, storage, or API."
3. **Show the security.** Open Admin dashboard. "SSRF and DNS-rebinding protection:
   the host is resolved once and the address is pinned into the socket, so a second DNS
   answer can't redirect to an internal IP. Private ranges, internal TLDs, and odd ports
   are all blocked."
4. **Show the diagnostics.** Type a non-allowlisted site. Point at the error page's
   **"Blocked by: LFB"** line. "Every failure is labelled by origin — LFB policy vs the
   upstream site vs a bad request — via `X-LFB-Error-Origin` headers. You always know
   who stopped a request."
5. **Close on the stack.** "Node core modules only, 44 tests, builds from a Dockerfile,
   deploys with a git push."

## Curated demo allowlist

These load fast and are demo-safe. Set this in Admin → Destination policy, or drop it
into `config.json` under `runtime`:

```json
"runtime": {
  "destinationMode": "allowlist",
  "allowlist": [
    "example.com", "*.example.com",
    "wikipedia.org", "*.wikipedia.org", "*.wikimedia.org",
    "duckduckgo.com", "*.duckduckgo.com", "html.duckduckgo.com",
    "developer.mozilla.org",
    "news.ycombinator.com"
  ]
}
```

Keep the list short. The fewer sites, the lower the chance one is slow when you click it.

## If the network dies mid-demo

- **Switch to screenshots/a short screen recording** you captured during setup. Record a
  60-second run beforehand as insurance.
- **Talk the architecture** off the diagram in README.md — judges care more about how it
  works than watching a page load.
- Do **not** try to jump onto the venue Wi-Fi to "get around" whatever's blocking you.
  It wastes demo time and it's the thing we're deliberately not doing.

## What this demo deliberately does NOT do

It does not route around any filter you don't control. It runs on your own infrastructure
on your own network. That's what makes it reliable — and it's the honest story to tell a
judge.
