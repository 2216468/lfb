'use strict';
// LFB admin dashboard.

(() => {
  const $ = (s) => document.querySelector(s);
  let csrf = '';
  let me = null;
  let settingsDirty = false;

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') opts.headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(path, opts);
    let d = {};
    try { d = await r.json(); } catch { /* empty */ }
    if (!r.ok) { const e = new Error(d.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
    return d;
  }

  function toast(msg, bad) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600);
  }

  const fmtBytes = (n) => {
    if (n < 1024) return `${n} B`;
    const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
  };
  const fmtNum = (n) => Intl.NumberFormat().format(n);
  const fmtDur = (s) => {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
  };
  const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

  function cell(text, cls) { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; return td; }
  function button(label, cls, fn) { const b = document.createElement('button'); b.className = `btn small ${cls}`; b.textContent = label; b.addEventListener('click', fn); return b; }

  function stat(k, v, s) {
    const d = document.createElement('div'); d.className = 'stat';
    const a = document.createElement('div'); a.className = 'k'; a.textContent = k;
    const b = document.createElement('div'); b.className = 'v'; b.textContent = v;
    d.append(a, b);
    if (s) { const c = document.createElement('div'); c.className = 's'; c.textContent = s; d.append(c); }
    return d;
  }

  async function refreshOverview() {
    const o = await api('GET', '/api/admin/overview');
    const c = o.stats.counters;
    const hitRate = o.cache.hits + o.cache.misses ? Math.round((o.cache.hits / (o.cache.hits + o.cache.misses)) * 100) : 0;
    const g = $('#stats');
    g.replaceChildren(
      stat('Uptime', fmtDur(o.stats.uptimeSec), `Node ${o.stats.node}`),
      stat('Proxy requests', fmtNum(c.proxyRequests), `${c.active} in flight`),
      stat('Data served', fmtBytes(c.bytesOut), `${fmtBytes(c.bytesIn)} uploaded`),
      stat('Latency p50 / p95', `${o.stats.latencyMs.p50} / ${o.stats.latencyMs.p95} ms`, `${o.stats.latencyMs.samples} samples, time to first byte`),
      stat('Cache', `${hitRate}%`, `${o.cache.entries} items · ${fmtBytes(o.cache.bytes)} / ${fmtBytes(o.cache.maxBytes)}`),
      stat('Blocked', fmtNum(c.blocked), `${fmtNum(c.rateLimited)} rate-limited · ${fmtNum(c.proxyErrors)} errors`),
      stat('Sessions', fmtNum(o.sessions), `${o.users} users · ${c.loginFailures} failed sign-ins`),
      stat('Memory', fmtBytes(o.stats.memory.rss), `heap ${fmtBytes(o.stats.memory.heapUsed)} · CPU ${(o.stats.cpuSec.user + o.stats.cpuSec.system).toFixed(1)}s`)
    );
    const rows = [
      ['TLS', o.config.tls ? 'enabled (native)' : o.config.trustProxy ? 'terminated by reverse proxy' : 'off (local only!)'],
      ['Port', String(o.config.port)],
      ['Allowed host names', o.config.allowedHosts.join(', ')],
      ['Allowed upstream ports', o.config.allowedPorts.join(', ')],
      ['Upstream timeout', `${o.config.requestTimeoutMs} ms`],
      ['Response cache', o.config.cacheEnabled ? 'enabled' : 'disabled']
    ];
    $('#server').replaceChildren(...rows.map(([k, v]) => { const tr = document.createElement('tr'); tr.append(cell(k, 'muted'), cell(v, 'mono')); return tr; }));
  }

  async function refreshUsers(list) {
    const users = list || (await api('GET', '/api/admin/users')).users;
    $('#users').replaceChildren(...users.map((u) => {
      const tr = document.createElement('tr');
      const name = cell(u.username);
      if (u.username === me.user.username) { const p = document.createElement('span'); p.className = 'pill'; p.textContent = 'you'; name.append(' ', p); }
      if (u.disabled) { const p = document.createElement('span'); p.className = 'pill bad'; p.textContent = 'disabled'; name.append(' ', p); }
      const role = document.createElement('td');
      const sel = document.createElement('select');
      for (const r of ['user', 'admin']) { const o = document.createElement('option'); o.value = r; o.textContent = r; o.selected = u.role === r; sel.append(o); }
      sel.addEventListener('change', () => patchUser(u.username, { role: sel.value }));
      role.append(sel);
      const actions = document.createElement('td');
      actions.className = 'row end';
      actions.append(
        button('Reset password', 'ghost', () => {
          const pw = prompt(`New password for ${u.username} (10+ characters):`);
          if (pw) patchUser(u.username, { password: pw }, 'Password reset; their sessions were signed out');
        }),
        button(u.disabled ? 'Enable' : 'Disable', 'ghost', () => patchUser(u.username, { disabled: !u.disabled })),
        button('Delete', 'danger', async () => {
          if (!confirm(`Delete user ${u.username}? Their bookmarks and history are removed too.`)) return;
          try { refreshUsers((await api('DELETE', `/api/admin/users/${encodeURIComponent(u.username)}`)).users); toast('User deleted'); }
          catch (e) { toast(e.message, true); }
        })
      );
      tr.append(name, role, cell(fmtTime(u.lastLoginAt), 'muted'), actions);
      return tr;
    }));
  }

  async function patchUser(name, body, msg = 'Saved') {
    try { refreshUsers((await api('PATCH', `/api/admin/users/${encodeURIComponent(name)}`, body)).users); toast(msg); }
    catch (e) { toast(e.message, true); refreshUsers(); }
  }

  async function refreshSessions(list) {
    const sessions = list || (await api('GET', '/api/admin/sessions')).sessions;
    if (!sessions.length) { $('#sessions').innerHTML = '<tr><td colspan="8" class="muted">No active sessions</td></tr>'; return; }
    $('#sessions').replaceChildren(...sessions.map((s) => {
      const tr = document.createElement('tr');
      const ua = s.ua.replace(/^Mozilla\/5\.0 /, '').slice(0, 60);
      const act = document.createElement('td');
      act.append(button('Revoke', 'danger', async () => {
        try { refreshSessions((await api('DELETE', `/api/admin/sessions/${s.ref}`)).sessions); toast('Session revoked'); }
        catch (e) { toast(e.message, true); }
      }));
      tr.append(cell(s.username), cell(s.ip, 'mono'), cell(ua, 'muted tiny'), cell(fmtTime(s.createdAt), 'muted'),
        cell(fmtTime(s.lastSeen), 'muted'), cell(fmtNum(s.requests), 'num'), cell(fmtBytes(s.bytes), 'num'), act);
      return tr;
    }));
  }

  async function refreshEvents() {
    const { events } = await api('GET', '/api/admin/events');
    if (!events.length) { $('#events').innerHTML = '<tr><td colspan="3" class="muted">Nothing logged yet</td></tr>'; return; }
    const cls = { blocked: 'warn', login_failed: 'bad', login_rate_limited: 'bad', upstream_error: 'warn', login: 'ok' };
    $('#events').replaceChildren(...events.slice(0, 150).map((e) => {
      const tr = document.createElement('tr');
      const { t, type, ...rest } = e;
      const tdType = document.createElement('td');
      const p = document.createElement('span'); p.className = `pill ${cls[type] || ''}`; p.textContent = type.replace(/_/g, ' ');
      tdType.append(p);
      tr.append(cell(new Date(t).toLocaleTimeString(), 'muted mono'), tdType,
        cell(Object.entries(rest).map(([k, v]) => `${k}=${v}`).join('  '), 'mono'));
      return tr;
    }));
  }

  async function loadSettings() {
    const { settings: s } = await api('GET', '/api/admin/settings');
    const f = $('#settings-form');
    f.destinationMode.value = s.destinationMode;
    f.allowlist.value = (s.allowlist || []).join('\n');
    f.denylist.value = (s.denylist || []).join('\n');
    f.capacity.value = s.proxyRateLimit.capacity;
    f.refill.value = s.proxyRateLimit.refillPerSecond;
    f.bandwidthKBps.value = s.bandwidthKBps;
    f.searchEngine.value = s.searchEngine;
    settingsDirty = false;
  }

  $('#settings-form').addEventListener('input', () => { settingsDirty = true; });
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const lines = (v) => v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
    try {
      await api('PUT', '/api/admin/settings', {
        destinationMode: f.destinationMode.value,
        allowlist: lines(f.allowlist.value),
        denylist: lines(f.denylist.value),
        proxyRateLimit: { capacity: Number(f.capacity.value), refillPerSecond: Number(f.refill.value) },
        bandwidthKBps: Number(f.bandwidthKBps.value),
        searchEngine: f.searchEngine.value.trim()
      });
      await loadSettings();
      $('#settings-msg').textContent = 'Saved · applies immediately';
      setTimeout(() => { $('#settings-msg').textContent = ''; }, 2500);
    } catch (ex) { toast(ex.message, true); }
  });

  $('#user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      refreshUsers((await api('POST', '/api/admin/users', { username: f.username.value.trim(), password: f.password.value, role: f.role.value })).users);
      f.reset(); toast('User created');
    } catch (ex) { toast(ex.message, true); }
  });

  $('#cache-clear').addEventListener('click', async () => {
    try { await api('POST', '/api/admin/cache/clear'); refreshOverview(); toast('Cache cleared'); } catch (e) { toast(e.message, true); }
  });

  async function tick() {
    try {
      await Promise.all([refreshOverview(), refreshSessions(), refreshEvents()]);
      $('#live').className = 'pill ok'; $('#live').textContent = 'live';
    } catch (e) {
      $('#live').className = 'pill bad'; $('#live').textContent = e.status === 401 ? 'signed out' : 'offline';
      if (e.status === 401 || e.status === 403) location.href = '/';
    }
  }

  (async () => {
    try {
      me = await api('GET', '/api/me');
      if (me.user.role !== 'admin') throw Object.assign(new Error('Administrator access required.'), { status: 403 });
      csrf = me.csrf;
      $('#content').hidden = false;
      await Promise.all([tick(), refreshUsers(), loadSettings()]);
      setInterval(() => { if (!document.hidden) tick(); }, 5000);
      setInterval(() => { if (!document.hidden && !settingsDirty) loadSettings().catch(() => {}); }, 30000);
    } catch (e) {
      if (e.status === 401) { location.href = '/'; return; }
      $('#denied').hidden = false; $('#denied').textContent = e.message;
    }
  })();
})();
