import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKV } from '../core/kv.js';
import { NameError } from '../core/names.js';
import { ipKey, createAccounts, RateLimitError, SignupClosedError, NameTakenError } from '../core/accounts.js';

const ADMIN = 'deployer-token-0123456789';
function setup(opts = {}) {
  const kv = memoryKV();
  let t = 1_000_000;
  const clock = { advance: (ms) => { t += ms; } };
  const acc = createAccounts(kv, { adminToken: ADMIN, signupOpen: true, now: () => t, ...opts });
  return { kv, acc, clock };
}
async function dump(kv) {
  const all = {};
  for (const k of await kv.list('')) all[k] = (await kv.get(k)).value;
  return JSON.stringify(all);
}
const flip = (tok) => tok.slice(0, -1) + (tok.endsWith('A') ? 'B' : 'A');

test('signup returns a 32-byte base64url token and stores no token anywhere', async () => {
  const { kv, acc } = setup();
  const r = await acc.signup('Ann', '1.1.1.1');
  assert.equal(r.name, 'Ann');
  assert.match(r.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(r.token.length >= 40);
  assert.ok(!(await dump(kv)).includes(r.token));
  const other = await acc.signup('Bob', '1.1.1.1');
  assert.notEqual(other.token, r.token);
});

test('storage layout: user:<lower> and tokenidx:<sha256hex>', async () => {
  const { kv, acc } = setup();
  const { token } = await acc.signup('Ann', '1.1.1.1');
  const u = (await kv.get('user:ann')).value;
  assert.deepEqual(Object.keys(u).sort(), ['created', 'disabled', 'hash', 'name']);
  assert.match(u.hash, /^[0-9a-f]{64}$/);
  assert.equal((await kv.get('tokenidx:' + u.hash)).value, 'ann');
  assert.deepEqual(await acc.authenticate(token, '1.1.1.1'), { name: 'Ann', deployer: false, disabled: false });
});

test('authenticate accepts the token, rejects a flipped character, wrong and empty tokens', async () => {
  const { acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  assert.equal((await acc.authenticate(token, '2.2.2.2')).name, 'ann');
  assert.equal(await acc.authenticate(flip(token), '2.2.2.2'), null);
  assert.equal(await acc.authenticate('x'.repeat(5000), '2.2.2.2'), null);
  assert.equal(await acc.authenticate('', '2.2.2.2'), null);
  assert.equal(await acc.authenticate(undefined, '2.2.2.2'), null);
  assert.equal(await acc.authenticate(token.toUpperCase(), '2.2.2.2'), null);
});

test('Alice and alice collide; reserved and hostile names are rejected', async () => {
  const { acc } = setup();
  await acc.signup('Alice', '1.1.1.1');
  await assert.rejects(acc.signup('alice', '1.1.1.1'), NameTakenError);
  let n = 0;
  for (const bad of ['api', 'Admin', '..', 'a/b', 'аlice', 'x'.repeat(65), 'deployer', 'Deployer']) {
    await assert.rejects(acc.signup(bad, '9.9.9.' + n++), NameError, bad);
  }
});

test('adminToken shorter than 16 chars throws', () => {
  assert.throws(() => createAccounts(memoryKV(), { adminToken: 'short', signupOpen: true }));
  assert.throws(() => createAccounts(memoryKV(), { adminToken: 12345678901234567, signupOpen: true }));
  assert.doesNotThrow(() => createAccounts(memoryKV(), { signupOpen: true }));
});

test('admin token authenticates as the deployer and creates nothing', async () => {
  const { kv, acc } = setup();
  assert.deepEqual(await acc.authenticate(ADMIN, '1.1.1.1'), { name: 'deployer', deployer: true, disabled: false });
  assert.deepEqual(await kv.list('user:'), []);
  assert.deepEqual(await kv.list('tokenidx:'), []);
  assert.equal(await acc.authenticate(flip(ADMIN), '1.1.1.1'), null);
  const none = createAccounts(memoryKV(), { signupOpen: true });
  assert.equal(await none.authenticate(ADMIN, '1.1.1.1'), null); // no deployer configured
});

test('disabled users can never authenticate, even with the right token', async () => {
  const { acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  await acc.setDisabled('Ann', true);
  assert.equal(await acc.authenticate(token, '1.1.1.1'), null);
  await acc.setDisabled('ann', false);
  assert.equal((await acc.authenticate(token, '1.1.1.1')).name, 'ann');
  await assert.rejects(acc.setDisabled('nobody', true));
});

test('rotate invalidates the old token and keeps no token in storage', async () => {
  const { kv, acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  const fresh = await acc.rotate('ann');
  assert.notEqual(fresh, token);
  assert.match(fresh, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await acc.authenticate(token, '1.1.1.1'), null);
  assert.equal((await acc.authenticate(fresh, '1.1.1.1')).name, 'ann');
  assert.equal((await kv.list('tokenidx:')).length, 1);
  const d = await dump(kv);
  assert.ok(!d.includes(token) && !d.includes(fresh));
  await assert.rejects(acc.rotate('nobody'));
});

test('6th signup in a minute from one ip is rate limited; other ips and later windows are fine', async () => {
  const { acc, clock } = setup();
  for (let i = 0; i < 5; i++) await acc.signup('user' + i, '5.5.5.5');
  await assert.rejects(acc.signup('user5', '5.5.5.5'), RateLimitError);
  await acc.signup('user6', '6.6.6.6');
  clock.advance(60_001);
  await acc.signup('user7', '5.5.5.5');
});

test('rate limit counts failed attempts too (bad names)', async () => {
  const { acc } = setup();
  for (let i = 0; i < 5; i++) await assert.rejects(acc.signup('..', '5.5.5.5'), NameError);
  await assert.rejects(acc.signup('fine', '5.5.5.5'), RateLimitError);
});

test('signupOpen:false refuses; setSignupOpen overrides the default', async () => {
  const { acc } = setup({ signupOpen: false });
  assert.equal(await acc.isSignupOpen(), false);
  await assert.rejects(acc.signup('ann', '1.1.1.1'), SignupClosedError);
  await acc.setSignupOpen(true);
  assert.equal(await acc.isSignupOpen(), true);
  await acc.signup('ann', '1.1.1.1');
  await acc.setSignupOpen(false);
  await assert.rejects(acc.signup('bob', '1.1.1.1'), SignupClosedError);
});

test('failed guesses are counted per ip; the 11th within a minute is refused, and so is the right deployer token (lockout)', async () => {
  const { acc, clock } = setup();
  for (let i = 0; i < 10; i++) assert.equal(await acc.authenticate('bad' + i, '7.7.7.7'), null);
  await assert.rejects(acc.authenticate('bad11', '7.7.7.7'), RateLimitError);
  // documented lockout: while the window lasts, even the correct deployer token from this ip is refused
  await assert.rejects(acc.authenticate(ADMIN, '7.7.7.7'), RateLimitError);
  assert.equal((await acc.authenticate(ADMIN, '8.8.8.8')).deployer, true); // other ip unaffected
  clock.advance(60_001);
  assert.equal((await acc.authenticate(ADMIN, '7.7.7.7')).deployer, true);
});

test('a valid user token is never rate limited, even from an ip that is locked out', async () => {
  const { acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  for (let i = 0; i < 11; i++) await acc.authenticate('bad' + i, '7.7.7.7').catch(() => {});
  assert.equal((await acc.authenticate(token, '7.7.7.7')).name, 'ann');
});

test('anonymous requests (no token) are not counted as failures', async () => {
  const { kv, acc } = setup();
  for (let i = 0; i < 30; i++) assert.equal(await acc.authenticate(undefined, '7.7.7.7'), null);
  assert.deepEqual(await kv.list('rl:'), []);
});

test('onSignup hook runs with the name; a failing hook rolls the account back', async () => {
  const calls = [];
  const { kv, acc } = setup({ onSignup: async (n) => { calls.push(n); } });
  await acc.signup('Ann', '1.1.1.1');
  assert.deepEqual(calls, ['Ann']);

  const bad = setup({ onSignup: async () => { throw new Error('boom'); } });
  await assert.rejects(bad.acc.signup('bob', '1.1.1.1'), /boom/);
  assert.deepEqual(await bad.kv.list('user:'), []);
  assert.deepEqual(await bad.kv.list('tokenidx:'), []);
  void kv;
});

test('concurrent signups for the same name: exactly one wins', async () => {
  const { acc } = setup();
  const res = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => acc.signup('Ann', '10.0.0.' + i)));
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
});

test('errors never contain the token', async () => {
  const { acc } = setup();
  const secret = 'S3cretS3cretS3cretS3cretS3cretS3cret';
  for (let i = 0; i < 11; i++) {
    try { await acc.authenticate(secret, '4.4.4.4'); } catch (e) { assert.ok(!String(e.message).includes(secret)); }
  }
});

test('50 parallel wrong tokens from one ip: at most 10 get past the gate, the rest are refused', async () => {
  const kv = memoryKV();
  const realGet = kv.get.bind(kv);
  kv.get = async (k) => { const r = await realGet(k); if (k.startsWith('rl:')) await new Promise((res) => setImmediate(res)); return r; };
  const acc = createAccounts(kv, { adminToken: ADMIN, signupOpen: true, now: () => 1_000_000 });
  const res = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => acc.authenticate('wrong-token-' + i, '7.7.7.7')));
  const refused = res.filter((r) => r.status === 'rejected' && r.reason instanceof RateLimitError).length;
  // a null result is only produced after the slot was won, i.e. after the deployer comparison was allowed
  const passedGate = res.filter((r) => r.status === 'fulfilled' && r.value === null).length;
  assert.equal(refused + passedGate, 50);
  assert.ok(passedGate <= 10, 'passed ' + passedGate);
  assert.ok(refused >= 40);
});

test('50 parallel VALID user tokens from one ip all succeed and write no rl:* key', async () => {
  const { kv, acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  const puts = [];
  const realPut = kv.put.bind(kv);
  kv.put = async (k, ...r) => { puts.push(k); return realPut(k, ...r); };
  const realGet = kv.get.bind(kv);
  kv.get = async (k) => { const r = await realGet(k); await new Promise((res) => setImmediate(res)); return r; };
  const res = await Promise.all(Array.from({ length: 50 }, () => acc.authenticate(token, '7.7.7.7')));
  assert.ok(res.every((r) => r && r.name === 'ann'));
  assert.deepEqual(puts, []); // reads only
});

test('a valid deployer token works after a few wrong guesses and gives its slot back', async () => {
  const { kv, acc } = setup();
  for (let i = 0; i < 5; i++) assert.equal(await acc.authenticate('bad' + i, '7.7.7.7'), null);
  assert.equal((await acc.authenticate(ADMIN, '7.7.7.7')).deployer, true);
  assert.equal((await kv.get('rl:auth:7.7.7.7')).value.n, 5); // reserved then released
  for (let i = 5; i < 10; i++) assert.equal(await acc.authenticate('bad' + i, '7.7.7.7'), null);
  await assert.rejects(acc.authenticate('bad10', '7.7.7.7'), RateLimitError);
});

test('a disabled user token counts as a failed attempt', async () => {
  const { acc } = setup();
  const { token } = await acc.signup('ann', '1.1.1.1');
  await acc.setDisabled('ann', true);
  for (let i = 0; i < 10; i++) assert.equal(await acc.authenticate(token, '7.7.7.7'), null);
  await assert.rejects(acc.authenticate(token, '7.7.7.7'), RateLimitError);
});

test('ipKey: IPv6 buckets by /64, IPv4-mapped is the IPv4, junk shares one bucket', () => {
  assert.equal(ipKey('1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('001.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('::FFFF:102:304'), '1.2.3.4');
  assert.equal(ipKey('0:0:0:0:0:ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:DB8:1:2::1'));
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:db8:1:2:0:0:0:0'));
  assert.equal(ipKey('2001:db8:1:2::'), ipKey('2001:db8:1:2:ffff::1%eth0'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('2001:db8::1'), ipKey('2001:db8:0:0:5::9'));
  assert.notEqual(ipKey('::1'), ipKey('::2:0:0:0:1')); // ::1 is 0:0:0:0:..., the other has hextet 5 = 2 but /64 is all zero
  for (const bad of ['', 'x', '1.2.3', '1.2.3.256', '1:2:3', '1::2::3', '1:2:3:4:5:6:7:8:9', 'g::1', '::ffff:1.2.3.999', undefined, null, 5, 'a'.repeat(65)]) {
    assert.equal(ipKey(bad), 'unknown', String(bad));
  }
});

test('addresses in the same IPv6 /64 share one signup budget', async () => {
  const { acc } = setup();
  for (let i = 0; i < 5; i++) await acc.signup('u' + i, `2001:db8:1:2:${i}::${i + 1}`);
  await assert.rejects(acc.signup('u9', '2001:db8:1:2:ffff::9'), RateLimitError);
  await acc.signup('u10', '2001:db8:1:3::1');
});
