'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NetGuard, PolicyError, isPublicIp, hostMatches, validatePattern } = require('../server/netguard');

test('isPublicIp classifies IPv4', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1']) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.5', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.1']) assert.equal(isPublicIp(ip), false, ip);
});

test('isPublicIp classifies IPv6 including embedded IPv4', () => {
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '64:ff9b::808:808']) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '::ffff:10.0.0.1', '64:ff9b::a00:1', '2001:db8::1', '2002:7f00:1::1', 'fe80::1%eth0', '::127.0.0.1']) assert.equal(isPublicIp(ip), false, ip);
  assert.equal(isPublicIp('not-an-ip'), false);
});

test('hostMatches handles exact and wildcard patterns', () => {
  assert.ok(hostMatches('example.com', 'example.com'));
  assert.ok(hostMatches('EXAMPLE.com.', 'example.com'));
  assert.ok(!hostMatches('www.example.com', 'example.com'));
  assert.ok(hostMatches('www.example.com', '*.example.com'));
  assert.ok(hostMatches('a.b.example.com', '*.example.com'));
  assert.ok(!hostMatches('example.com', '*.example.com'));
  assert.ok(!hostMatches('badexample.com', '*.example.com'));
  assert.ok(!hostMatches('example.com.evil.net', 'example.com'));
});

test('validatePattern', () => {
  assert.ok(validatePattern('example.com'));
  assert.ok(validatePattern('*.example.com'));
  assert.ok(!validatePattern('exa mple.com'));
  assert.ok(!validatePattern('http://x.com/'));
});

function guard(runtime = {}, security = {}, lookup) {
  return new NetGuard({
    security: { allowPrivateNetworks: false, allowedPorts: [80, 443], ...security },
    getRuntime: () => ({ destinationMode: 'allowlist', allowlist: ['example.com', '*.example.com'], denylist: [], ...runtime }),
    lookup
  });
}

test('checkUrl enforces scheme, credentials, ports, lists', () => {
  const g = guard();
  assert.equal(g.checkUrl('https://example.com/a').hostname, 'example.com');
  assert.ok(g.checkUrl('http://sub.example.com/'));
  const bad = [
    ['ftp://example.com/', 'invalid'], ['https://user:pw@example.com/', 'invalid'], ['https://example.com:22/', 'blocked'],
    ['https://other.org/', 'not_allowed'], ['not a url', 'invalid'], ['javascript:alert(1)', 'invalid']
  ];
  for (const [u, code] of bad) assert.throws(() => g.checkUrl(u), (e) => e instanceof PolicyError && e.code === code, u);
});

test('checkUrl blocks private literals and internal names even in open mode', () => {
  const g = guard({ destinationMode: 'open' });
  assert.ok(g.checkUrl('https://anything.org/'));
  for (const u of ['http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://localhost/',
    'http://printer.local/', 'http://db.internal/', 'http://0x7f000001/', 'http://2130706433/', 'http://[::ffff:127.0.0.1]/']) {
    assert.throws(() => g.checkUrl(u), PolicyError, u);
  }
});

test('denylist wins over allowlist', () => {
  const g = guard({ denylist: ['bad.example.com'] });
  assert.throws(() => g.checkUrl('https://bad.example.com/'), /denylist/);
  assert.ok(g.checkUrl('https://good.example.com/'));
});

test('resolve rejects hosts that resolve to private addresses (DNS rebinding / SSRF)', async () => {
  const g = guard({}, {}, async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]);
  await assert.rejects(g.resolve('example.com'), /non-public/);
  const ok = guard({}, {}, async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.deepEqual(await ok.resolve('example.com'), [{ address: '93.184.216.34', family: 4 }]);
});

test('resolve caches answers so a later rebinding answer is not used', async () => {
  let calls = 0;
  const g = guard({}, {}, async () => (++calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]));
  await g.resolve('example.com');
  const second = await g.resolve('example.com');
  assert.equal(second[0].address, '93.184.216.34');
  assert.equal(calls, 1);
});

test('pinnedLookup only returns validated addresses', async () => {
  const lookup = NetGuard.pinnedLookup([{ address: '93.184.216.34', family: 4 }, { address: '2606:2800::1', family: 6 }]);
  await new Promise((resolve) => lookup('evil.rebind', {}, (err, addr, fam) => { assert.equal(addr, '93.184.216.34'); assert.equal(fam, 4); resolve(); }));
  await new Promise((resolve) => lookup('x', { family: 6 }, (err, addr) => { assert.equal(addr, '2606:2800::1'); resolve(); }));
  await new Promise((resolve) => lookup('x', { all: true }, (err, list) => { assert.equal(list.length, 2); resolve(); }));
});
