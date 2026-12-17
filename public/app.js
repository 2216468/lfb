'use strict';
// LFB browser shell. No framework, no build step.

(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const state = {
    me: null,
    stack: [],          // navigation history (real URLs)
    idx: -1,
    current: '',        // real URL currently shown ('' = start page)
    loading: false,
    pending: null,      // URL we asked the frame to load
    bookmarks: [],
    history: []
  };

  const TAGLINES = [
    'Surf responsibly. Or at least amusingly.',
    'Fewer bytes, more giggles.',
    'All the internet, none of the baggage.',
    'Now with 0% bloat and 100% whimsy.',
    'Your tabs called. They miss you.',
    'Lightweight. Funny. Occasionally a browser.'
  ];

  // ---------- API ----------
  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (state.me && method !== 'GET') opts.headers['X-CSRF-Token'] = state.me.csrf;
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(path, opts);
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && path !== '/api/login') { showLogin(); }
    if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; throw e; }
    return data;
  }

  // ---------- helpers ----------
  function toast(msg, bad = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (bad ? ' bad' : '');
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }

  function avatar(url, small) {
    const h = hostOf(url);
    const el = document.createElement('span');
    el.className = 'avatar' + (small ? ' sm' : '');
    el.textContent = (h[0] || '?');
    let hash = 0;
    for (const c of h) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    el.style.background = `hsl(${hash % 360} 65% 70%)`;
    return el;
  }

  function ago(t) {
    const s = Math.max(1, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  }

  // Turn address-bar input into a URL: explicit URL, bare domain, or search.
  function resolveInput(raw) {
    const v = raw.trim();
    if (!v) return null;
    if (/^https?:\/\//i.test(v)) { try { return new URL(v).href; } catch { /* fall through to search */ } }
    if (!/\s/.test(v) && (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(v) || /^\[[0-9a-f:]+\](:\d+)?/i.test(v))) {
      try { return new URL('https://' + v).href; } catch { /* search */ }
    }
    return state.me.settings.searchEngine.replace('%s', encodeURIComponent(v));
  }

  function proxify(url) {
    const u = new URL(url);
    return `/p/${state.me.proxyToken}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
  }

  // ---------- navigation ----------
  const frame = () => $('#view');

  function setLoading(on) {
    state.loading = on;
    $('#progress').classList.toggle('on', on);
    $('#reload-icon').setAttribute('href', on ? '#i-stop' : '#i-reload');
    $('#btn-reload').title = on ? 'Stop' : 'Reload';
    clearTimeout(setLoading.guard);
    if (on) setLoading.guard = setTimeout(() => setLoading(false), 30000);
  }

  function updateChrome() {
    $('#btn-back').disabled = state.idx <= 0 && !state.current;
    $('#btn-fwd').disabled = state.idx >= state.stack.length - 1;
    const addr = $('#addr');
    if (document.activeElement !== addr) addr.value = state.current;
    const badge = $('#addr-badge');
    let icon = '#i-search', cls = 'addr-badge', title = 'Search or enter address';
    if (state.current) {
      const https = state.current.startsWith('https:');
      icon = https ? '#i-lock' : '#i-warn';
      cls += https ? ' secure' : ' insecure';
      title = https ? 'Encrypted end to end: you ⇄ LFB ⇄ site' : 'Site connection is not encrypted (LFB ⇄ site uses plain HTTP)';
    }
    badge.className = cls;
    badge.title = title;
    $('#addr-badge-icon').setAttribute('href', icon);
    const star = $('#btn-star');
    star.disabled = !state.current;
    const marked = state.bookmarks.some((b) => b.url === state.current);
    star.classList.toggle('on', marked);
    star.title = marked ? 'Remove bookmark' : 'Bookmark this page';
    document.title = state.current ? `${state.title || hostOf(state.current)} · LFB` : 'LFB · Lightweight Funny Browser';
  }

  function load(url) {
    state.current = url;
    state.title = '';
    state.pending = url;
    $('#start').hidden = true;
    frame().hidden = false;
    setLoading(true);
    frame().src = proxify(url);
    updateChrome();
  }

  function go(url) {
    if (!url) return;
    state.stack = state.stack.slice(0, state.idx + 1);
    state.stack.push(url);
    state.idx = state.stack.length - 1;
    load(url);
  }

  function showStart() {
    state.current = '';
    setLoading(false);
    frame().hidden = true;
    frame().src = 'about:blank';
    $('#start').hidden = false;
    renderStart();
    updateChrome();
    setTimeout(() => $('#start-input').focus(), 0);
  }

  function back() {
    if (state.idx > 0) { state.idx--; load(state.stack[state.idx]); }
    else if (state.current) { state.idx = -1; showStart(); }
  }
  function forward() { if (state.idx < state.stack.length - 1) { state.idx++; load(state.stack[state.idx]); } }
  function reload() {
    if (state.loading) { frame().src = 'about:blank'; setLoading(false); return; }
    if (state.current) load(state.current);
  }
  function home() {
    const hp = state.me.prefs.homepage;
    if (hp) go(hp); else { state.stack = state.stack.slice(0, state.idx + 1); showStart(); }
  }

  // Messages from proxied pages (injected shim / error pages).
  window.addEventListener('message', (e) => {
    if (e.source !== frame().contentWindow) return;
    const d = e.data;
    if (!d || d.lfb !== 'nav' || typeof d.url !== 'string') return;
    if (typeof d.title === 'string') state.title = d.title.slice(0, 200);
    if (d.url && d.url !== state.current) {
      // In-page navigation (link click, form, redirect, pushState).
      // The first report after we started a load is that load (possibly redirected): replace.
      if (state.pending) state.stack[state.idx] = d.url;
      else { state.stack = state.stack.slice(0, state.idx + 1); state.stack.push(d.url); state.idx = state.stack.length - 1; }
      state.current = d.url;
    }
    state.pending = null;
    updateChrome();
  });

  // ---------- address bar suggestions ----------
  let sugIdx = -1;
  function renderSuggest() {
    const q = $('#addr').value.trim().toLowerCase();
    const ul = $('#suggest');
    ul.textContent = '';
    sugIdx = -1;
    if (!q) { ul.hidden = true; return; }
    const seen = new Set();
    const items = [...state.bookmarks, ...state.history]
      .filter((x) => (x.url.toLowerCase().includes(q) || (x.title || '').toLowerCase().includes(q)) && !seen.has(x.url) && seen.add(x.url))
      .slice(0, 7);
    for (const it of items) {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.dataset.url = it.url;
      li.append(avatar(it.url, true));
      const t = document.createElement('span'); t.className = 't'; t.textContent = it.title || hostOf(it.url);
      const u = document.createElement('span'); u.className = 'u'; u.textContent = it.url.replace(/^https?:\/\//, '');
      li.append(t, u);
      li.addEventListener('mousedown', (e) => { e.preventDefault(); ul.hidden = true; $('#addr').blur(); go(it.url); });
      ul.append(li);
    }
    ul.hidden = items.length === 0;
  }
  function moveSuggest(d) {
    const lis = $$('#suggest li');
    if (!lis.length) return;
    sugIdx = (sugIdx + d + lis.length) % lis.length;
    lis.forEach((li, i) => li.classList.toggle('active', i === sugIdx));
    $('#addr').value = lis[sugIdx].dataset.url;
  }

  // ---------- data: bookmarks & history ----------
  async function loadBookmarks() { state.bookmarks = (await api('GET', '/api/bookmarks')).bookmarks; renderBookmarks(); }
  async function loadHistory() { state.history = (await api('GET', '/api/history')).history; renderHistory(); }

  function listItem(item, { onDelete, when } = {}) {
    const li = document.createElement('li');
    li.tabIndex = 0;
    li.append(avatar(item.url, true));
    const meta = document.createElement('div'); meta.className = 'meta';
    const t = document.createElement('div'); t.className = 't'; t.textContent = item.title || hostOf(item.url);
    const u = document.createElement('div'); u.className = 'u'; u.textContent = item.url.replace(/^https?:\/\//, '');
    meta.append(t, u);
    li.append(meta);
    if (when) { const w = document.createElement('span'); w.className = 'when'; w.textContent = ago(item.t); li.append(w); }
    if (onDelete) {
      const del = document.createElement('button');
      del.className = 'icon-btn small'; del.title = 'Remove'; del.setAttribute('aria-label', 'Remove');
      del.innerHTML = '<svg class="ico sm"><use href="#i-trash"/></svg>';
      del.addEventListener('click', (e) => { e.stopPropagation(); onDelete(); });
      li.append(del);
    }
    const open = () => { closePanel(); go(item.url); };
    li.addEventListener('click', open);
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return li;
  }

  async function removeBookmark(b) {
    try { await api('DELETE', `/api/bookmarks/${encodeURIComponent(b.id)}`); await loadBookmarks(); updateChrome(); toast('Bookmark removed'); }
    catch (e) { toast(e.message, true); }
  }

  function renderBookmarks() {
    const ul = $('#bm-list');
    ul.textContent = '';
    if (!state.bookmarks.length) { ul.innerHTML = '<li class="empty">No bookmarks yet. Click ☆ in the address bar to add one.</li>'; }
    for (const b of [...state.bookmarks].reverse()) ul.append(listItem(b, { onDelete: () => removeBookmark(b) }));
    renderStart();
  }

  function renderHistory() {
    const ul = $('#hist-list');
    ul.textContent = '';
    if (!state.history.length) ul.innerHTML = `<li class="empty">${state.me.prefs.recordHistory ? 'Nothing here yet.' : 'Recording is off (see Settings).'}</li>`;
    for (const h of state.history) ul.append(listItem(h, { when: true }));
    renderStart();
  }

  function renderStart() {
    if (!state.me) return;
    const tiles = $('#tiles');
    tiles.textContent = '';
    if (!state.bookmarks.length) tiles.innerHTML = '<div class="empty">Bookmarks you add show up here.</div>';
    for (const b of state.bookmarks.slice(0, 12)) {
      const el = document.createElement('button');
      el.className = 'tile'; el.title = b.url;
      el.append(avatar(b.url));
      const s = document.createElement('span'); s.textContent = b.title || hostOf(b.url);
      el.append(s);
      el.addEventListener('click', () => go(b.url));
      tiles.append(el);
    }
    const rec = $('#start-recent');
    rec.textContent = '';
    if (!state.history.length) rec.innerHTML = '<li class="empty">Pages you visit appear here.</li>';
    for (const h of state.history.slice(0, 6)) rec.append(listItem(h, { when: true }));

    $('#start-desktop').hidden = !state.me.desktop;

    const note = $('#start-allow');
    const allow = state.me.settings.allowlist;
    if (state.me.demo) {
      note.hidden = false;
      note.textContent = 'Offline demo — simulated sites, no network: ';
      ['home.demo', 'wiki.demo', 'news.demo'].forEach((h, i, arr) => {
        const b = document.createElement('button');
        b.textContent = h;
        b.addEventListener('click', () => go('https://' + h));
        note.append(b);
        if (i < arr.length - 1) note.append(' · ');
      });
    } else if (state.me.settings.destinationMode === 'allowlist' && allow.length) {
      note.hidden = false;
      note.textContent = 'Approved destinations: ';
      const shown = [...new Set(allow.map((p) => p.replace(/^\*\./, '')))].slice(0, 6);
      shown.forEach((h, i) => {
        const b = document.createElement('button');
        b.textContent = h;
        b.addEventListener('click', () => go('https://' + h));
        note.append(b);
        if (i < shown.length - 1) note.append(' · ');
      });
      if (allow.length > shown.length) note.append(' …');
    } else note.hidden = true;
  }

  // ---------- panel ----------
  function openPanel(tab) {
    const p = $('#panel');
    p.hidden = false;
    $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('[data-pane]').forEach((s) => { s.hidden = s.dataset.pane !== tab; });
    if (tab === 'history') loadHistory().catch(() => {});
    if (tab === 'bookmarks') loadBookmarks().catch(() => {});
    if (tab === 'settings') fillSettings();
    p.dataset.tab = tab;
  }
  function closePanel() { $('#panel').hidden = true; }
  function togglePanel(tab) { const p = $('#panel'); if (!p.hidden && p.dataset.tab === tab) closePanel(); else openPanel(tab); }

  function fillSettings() {
    const me = state.me;
    $('#who').textContent = me.user.username;
    $('#who-role').textContent = me.user.role;
    $('#admin-link').hidden = me.user.role !== 'admin';
    const f = $('#prefs-form');
    f.homepage.value = me.prefs.homepage || '';
    f.recordHistory.checked = !!me.prefs.recordHistory;
    $('#dest-info').textContent = me.settings.destinationMode === 'allowlist'
      ? `Restricted to ${me.settings.allowlist.length} approved host patterns: ${me.settings.allowlist.join(', ')}`
      : 'Open mode: any public website (private and internal networks are always blocked).';
  }

  // ---------- connection status ----------
  async function ping() {
    const el = $('#conn'), txt = $('#conn-text');
    const t0 = performance.now();
    try {
      const r = await fetch('/api/ping', { cache: 'no-store', credentials: 'same-origin' });
      const d = await r.json();
      const ms = Math.round(performance.now() - t0);
      if (!d.auth) { showLogin(); return; }
      el.className = 'conn ' + (ms < 300 ? 'ok' : 'slow');
      txt.textContent = `${ms} ms`;
      el.title = `Connected · ${ms} ms round trip · ${location.protocol === 'https:' ? 'HTTPS' : 'HTTP (not encrypted)'}`;
    } catch {
      el.className = 'conn down'; txt.textContent = 'offline'; el.title = 'Cannot reach the LFB server';
    }
  }

  // ---------- auth ----------
  function showLogin() {
    state.me = null;
    $('#shell').hidden = true;
    $('#login').hidden = false;
    frame().src = 'about:blank';
    setTimeout(() => $('#login-form').username.focus(), 0);
  }

  async function enter(me) {
    state.me = me;
    $('#login').hidden = true;
    $('#shell').hidden = false;
    $('#tagline').textContent = TAGLINES[Math.floor(Math.random() * TAGLINES.length)];
    $('#btn-desktop').hidden = !me.desktop;
    if (me.desktop) { $('#btn-desktop').href = me.desktop; $('#start-desktop-link').href = me.desktop; }
    await Promise.all([loadBookmarks(), loadHistory()]).catch(() => {});
    ping();
    const hp = me.prefs.homepage;
    if (hp) go(hp); else showStart();
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const err = $('#login-error');
    err.textContent = '';
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      const me = await api('POST', '/api/login', { username: f.username.value, password: f.password.value });
      f.password.value = '';
      await enter(me);
    } catch (ex) { err.textContent = ex.message; }
    finally { btn.disabled = false; }
  });

  $('#logout').addEventListener('click', async () => {
    try { await api('POST', '/api/logout'); } catch { /* already gone */ }
    closePanel();
    showLogin();
  });

  // ---------- wire up ----------
  $('#addr-form').addEventListener('submit', (e) => {
    e.preventDefault();
    $('#suggest').hidden = true;
    const url = resolveInput($('#addr').value);
    if (url) { $('#addr').blur(); go(url); }
  });
  $('#addr').addEventListener('input', renderSuggest);
  $('#addr').addEventListener('focus', (e) => e.target.select());
  $('#addr').addEventListener('blur', () => { setTimeout(() => { $('#suggest').hidden = true; updateChrome(); }, 100); });
  $('#addr').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSuggest(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(-1); }
    else if (e.key === 'Escape') { $('#suggest').hidden = true; e.target.value = state.current; e.target.blur(); }
  });
  $('#start-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInput($('#start-input').value);
    if (url) { $('#start-input').value = ''; go(url); }
  });

  $('#btn-back').addEventListener('click', back);
  $('#btn-fwd').addEventListener('click', forward);
  $('#btn-reload').addEventListener('click', reload);
  $('#btn-home').addEventListener('click', home);
  frame().addEventListener('load', () => { if (frame().src !== 'about:blank') setLoading(false); });

  $('#btn-star').addEventListener('click', async () => {
    const url = state.current;
    if (!url) return;
    const existing = state.bookmarks.find((b) => b.url === url);
    if (existing) return removeBookmark(existing);
    try {
      await api('POST', '/api/bookmarks', { url, title: state.title || hostOf(url) });
      await loadBookmarks(); updateChrome(); toast('Bookmarked ★');
    } catch (e) { toast(e.message, true); }
  });

  $$('[data-panel]').forEach((b) => b.addEventListener('click', () => togglePanel(b.dataset.panel)));
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => openPanel(b.dataset.tab)));
  $('#panel-close').addEventListener('click', closePanel);

  $('#hist-clear').addEventListener('click', async () => {
    try { await api('DELETE', '/api/history'); state.history = []; renderHistory(); toast('Recent activity cleared'); }
    catch (e) { toast(e.message, true); }
  });

  $('#prefs-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const r = await api('PUT', '/api/prefs', { homepage: f.homepage.value.trim(), recordHistory: f.recordHistory.checked });
      state.me.prefs = r.prefs;
      $('#prefs-msg').textContent = 'Saved';
      setTimeout(() => { $('#prefs-msg').textContent = ''; }, 2000);
    } catch (ex) { toast(ex.message, true); }
  });

  $('#cookies-clear').addEventListener('click', async () => {
    try { await api('POST', '/api/cookies/clear'); $('#cookies-msg').textContent = 'Cleared'; setTimeout(() => { $('#cookies-msg').textContent = ''; }, 2000); }
    catch (e) { toast(e.message, true); }
  });

  $('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('PUT', '/api/password', { current: f.current.value, next: f.next.value });
      f.reset();
      $('#pw-msg').textContent = 'Password updated. Other sessions were signed out.';
    } catch (ex) { $('#pw-msg').textContent = ''; toast(ex.message, true); }
  });

  document.addEventListener('keydown', (e) => {
    if (!state.me) return;
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (e.key === 'Escape' && !$('#panel').hidden) closePanel();
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); back(); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); forward(); }
    else if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); $('#addr').focus(); }
  });

  window.addEventListener('online', ping);
  window.addEventListener('offline', () => { $('#conn').className = 'conn down'; $('#conn-text').textContent = 'offline'; });
  setInterval(() => { if (state.me && !document.hidden) ping(); }, 15000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.me) ping(); });

  // ---------- boot ----------
  // Ask /api/ping first so a signed-out visit doesn't log a 401 in the console.
  fetch('/api/ping', { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => r.json())
    .then((p) => (p.auth ? fetch('/api/me', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : Promise.reject(r))) : Promise.reject()))
    .then(enter)
    .catch(showLogin);
})();
