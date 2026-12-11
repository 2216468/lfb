'use strict';
// Auth, sessions, rate limiting, cache, cookie jar.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable, pipeline } = require('node:stream');
const { hashPassword, verifyPassword, Users, Sessions, sessionCookie, parseCookies } = require('../server/auth');
const { Store } = require('../server/store');
const { TokenBucket, RateLimiter, throttleStream } = require('../server/ratelimit');
const { LruCache, sharedTtl } = require('../server/cache');
const { CookieJar } = require('../server/cookiejar');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lfb-test-'));

test('password hashing', () => {
  const h = hashPassword('correct horse battery');
  assert.match(h, /^scrypt\$/);
  assert.ok(verifyPassword('correct horse battery', h));
  assert.ok(!verifyPassword('wrong', h));
  assert.ok(!verifyPassword('x', 'garbage'));
  assert.notEqual(hashPassword('same-password'), hashPassword('same-password'), 'salted');
});

test('Users: validation, authentication, last-admin protection, persistence', () => {
  const dir = tmp();
  const store = new Store(dir, {});
  const users = new Users(store);
  assert.throws(() => users.create('a', 'longenough123'), /Username/);
  assert.throws(() => users.create('bob', 'short'), /10 characters/);
  users.create('root', 'adminpassword1', 'admin');
  users.create('bob', 'bobpassword12');
  assert.throws(() => users.create('bob', 'bobpassword12'), /exists/);
  assert.equal(users.authenticate('bob', 'bobpassword12').role, 'user');
  assert.equal(users.authenticate('bob', 'nope'), null);
  assert.equal(users.authenticate('ghost', 'whatever'), null);
  assert.equal(users.authenticate('__proto__', 'x'), null);
  assert.throws(() => users.remove('root'), /last admin/);
  assert.throws(() => users.update('root', { role: 'user' }), /last admin/);
  users.update('bob', { disabled: true });
  assert.equal(users.authenticate('bob', 'bobpassword12'), null, 'disabled user cannot sign in');
  store.flushAll();
  const reloaded = new Users(new Store(dir, {}));
  assert.equal(reloaded.count(), 2);
  assert.equal(fs.statSync(path.join(dir, 'users.json')).mode & 0o777, 0o600);
});

test('Sessions: lookup, idle expiry, per-user cap, proxy tokens', () => {
  const ss = new Sessions({ idleMinutes: 1, absoluteHours: 1, maxPerUser: 2 });
  const a = ss.create({ username: 'u', role: 'user' });
  assert.equal(ss.get(a.id), a);
  assert.equal(ss.getByProxyToken(a.proxyToken), a);
  assert.equal(ss.get('nope'), null);
  assert.equal(ss.get(undefined), null);
  a.lastSeen -= 61_000;
  assert.equal(ss.get(a.id), null, 'idle session expires');
  assert.equal(ss.getByProxyToken(a.proxyToken), null);
  const b = ss.create({ username: 'u', role: 'user' });
  ss.create({ username: 'u', role: 'user' });
  ss.create({ username: 'u', role: 'user' });
  assert.equal(ss.get(b.id), null, 'oldest evicted beyond cap');
  assert.equal(ss.list().length, 2);
  assert.ok(!JSON.stringify(ss.list()).includes(b.id));
  ss.close();
});

test('session cookie attributes', () => {
  assert.equal(sessionCookie('abc', true, 60), '__Host-lfb_sid=abc; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=60');
  assert.equal(sessionCookie('abc', false), 'lfb_sid=abc; Path=/; HttpOnly; SameSite=Strict');
  assert.deepEqual(parseCookies('a=1; b=2=3; a=9'), { a: '1', b: '2=3' });
});

test('TokenBucket and RateLimiter', () => {
  const b = new TokenBucket(3, 1, 0);
  assert.ok(b.take(1, 0) && b.take(1, 0) && b.take(1, 0));
  assert.ok(!b.take(1, 0));
  assert.ok(b.take(1, 1000), 'refills over time');
  assert.equal(b.waitFor(2, 1000), 2000);

  const rl = new RateLimiter({ capacity: 2, refillPerSec: 1, maxKeys: 3 });
  assert.ok(rl.allow('k', 1, 0) && rl.allow('k', 1, 0));
  assert.ok(!rl.allow('k', 1, 0));
  for (const k of ['a', 'b', 'c', 'd']) rl.allow(k, 1, 0);
  assert.equal(rl.buckets.size, 3, 'bounded key count');
});

test('throttleStream paces output', async () => {
  const bucket = new TokenBucket(4096, 20 * 1024);
  bucket.tokens = 0;
  const t0 = Date.now();
  let got = 0;
  await new Promise((resolve, reject) => pipeline(
    Readable.from([Buffer.alloc(10 * 1024)]), throttleStream(bucket),
    new Writable({ write(c, _e, cb) { got += c.length; cb(); } }),
    (e) => (e ? reject(e) : resolve())));
  const ms = Date.now() - t0;
  assert.equal(got, 10 * 1024);
  assert.ok(ms >= 400, `10KB at 20KB/s from empty bucket should take ~500ms, took ${ms}`);
});

test('LruCache evicts by bytes and expires', () => {
  const c = new LruCache({ maxBytes: 3000, maxEntryBytes: 2000 });
  const entry = (n) => ({ status: 200, headers: {}, body: Buffer.alloc(n), ttlSec: 10 });
  assert.ok(c.set('a', entry(800), 0));
  assert.ok(c.set('b', entry(800), 0));
  c.get('a', 1); // a is now most recent
  assert.ok(c.set('c', entry(800), 0));
  assert.equal(c.get('b', 1), null, 'least recently used evicted');
  assert.ok(c.get('a', 1));
  assert.ok(!c.set('big', entry(5000), 0), 'oversized entries rejected');
  assert.equal(c.get('a', 20_000), null, 'expired');
  assert.ok(c.bytes <= 3000);
});

test('sharedTtl only allows publicly cacheable responses', () => {
  assert.equal(sharedTtl({ 'cache-control': 'public, max-age=120' }, 3600), 120);
  assert.equal(sharedTtl({ 'cache-control': 'max-age=99999' }, 3600), 3600);
  assert.equal(sharedTtl({ 'cache-control': 'private, max-age=120' }, 3600), 0);
  assert.equal(sharedTtl({ 'cache-control': 'no-store' }, 3600), 0);
  assert.equal(sharedTtl({ 'cache-control': 'max-age=60', 'set-cookie': ['a=b'] }, 3600), 0);
  assert.equal(sharedTtl({}, 3600), 0);
  assert.equal(sharedTtl({ 'cache-control': 'max-age=10, s-maxage=50' }, 3600), 50);
});

test('CookieJar scoping', () => {
  const jar = new CookieJar();
  const u = new URL('https://www.example.com/app/page');
  jar.setFromHeaders(['a=1; Path=/', 'b=2', 'c=3; Domain=example.com; Path=/', 'd=4; Domain=evil.com', 'e=5; Secure; Path=/', 'f=6; Max-Age=0',
    '__Host-g=7; Secure; Path=/', '__Host-h=8; Path=/', 'i=9; Domain=com'], u);
  assert.equal(jar.header(new URL('https://www.example.com/app/x')), 'b=2; a=1; c=3; e=5; __Host-g=7');
  assert.equal(jar.header(new URL('https://www.example.com/other')), 'a=1; c=3; e=5; __Host-g=7');
  assert.equal(jar.header(new URL('https://api.example.com/')), 'c=3', 'domain cookie shared, host-only not');
  assert.equal(jar.header(new URL('http://www.example.com/app/x')), 'b=2; a=1; c=3', 'secure cookies only over https');
  assert.equal(jar.header(new URL('https://evil.com/')), '');
  jar.setFromHeaders('a=; Max-Age=0; Path=/', u);
  assert.ok(!jar.header(u).includes('a='), 'cookie deleted');
});
