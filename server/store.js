'use strict';
// Tiny JSON persistence: whole-file documents, atomic replace (write tmp + rename),
// debounced so bursts of changes cost one write. Good for the small amounts of
// state a personal server keeps (users, settings, bookmarks, history).

const fs = require('node:fs');
const path = require('node:path');

class JsonDoc {
  constructor(file, defaults, { debounceMs = 250 } = {}) {
    this.file = file;
    this.debounceMs = debounceMs;
    this.timer = null;
    this.data = structuredClone(defaults);
    if (fs.existsSync(file)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
        this.data = { ...this.data, ...loaded };
      } catch (e) {
        // Keep the broken file for inspection instead of silently overwriting it.
        const bad = `${file}.corrupt-${Date.now()}`;
        fs.renameSync(file, bad);
        console.error(`[store] ${file} was unreadable (${e.message}); moved to ${bad}`);
      }
    }
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.debounceMs);
    this.timer.unref();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

class Store {
  constructor(dataDir, runtimeDefaults) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.users = new JsonDoc(path.join(dataDir, 'users.json'), { users: {} });
    this.settings = new JsonDoc(path.join(dataDir, 'settings.json'), {});
    this.userdata = new JsonDoc(path.join(dataDir, 'userdata.json'), { byUser: {} });
    // Settings file only stores keys that were changed; defaults fill the rest.
    this.runtimeDefaults = runtimeDefaults;
  }

  get runtime() { return { ...this.runtimeDefaults, ...this.settings.data }; }

  updateRuntime(patch) {
    Object.assign(this.settings.data, patch);
    this.settings.save();
    return this.runtime;
  }

  userData(username) {
    const all = this.userdata.data.byUser;
    if (!all[username]) {
      all[username] = { bookmarks: [], history: [], prefs: { homepage: '', recordHistory: true } };
    }
    return all[username];
  }

  touchUserData() { this.userdata.save(); }

  flushAll() {
    this.users.flush();
    this.settings.flush();
    this.userdata.flush();
  }
}

module.exports = { Store, JsonDoc };
