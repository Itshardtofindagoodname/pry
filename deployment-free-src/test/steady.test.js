// Storage that fails now and then must not show up as "Something went wrong", and tokens never travel in the clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedKV, memoryKV, ConflictError } from '../core/kv.js';
import { createHandler } from '../core/router.js';
import { netlifyKV, netlifyBlobs } from '../adapters/netlify/blobs.js';
import { limiter, retrying } from '../adapters/retry.js';
import { fakeNetlify } from './fakes-netlify.js';
import { makeServer } from './helpers.js';

const FAST = { base: 1 };
// A store that throws on a share of its calls, like a service under load.
function flaky(store, every) {
  let n = 0, failures = 0;
  const wrap = (f) => async (...a) => { if (++n % every === 0) { failures++; throw new Error('503 from storage'); } return f(...a); };
  return { store: Object.fromEntries(Object.entries(store).map(([k, f]) => [k, typeof f === 'function' ? wrap(f.bind(store)) : f])), failures: () => failures };
}

test('retrying: tries again, gives up after the last try, never retries our own bad input', async () => {
  let n = 0;
  assert.equal(await retrying(async () => { if (++n < 3) throw new Error('x'); return 'ok'; }, FAST), 'ok');
  n = 0;
  await assert.rejects(retrying(async () => { n++; throw new Error('always'); }, FAST), /always/);
  assert.equal(n, 4);
  n = 0;
  await assert.rejects(retrying(async () => { n++; throw new TypeError('bad'); }, FAST), TypeError);
  assert.equal(n, 1);
});

test('limiter: never more than the limit at once', async () => {
  const run = limiter(3);
  let now = 0, peak = 0;
  await Promise.all(Array.from({ length: 20 }, () => run(async () => { peak = Math.max(peak, ++now); await new Promise((r) => setTimeout(r, 2)); now--; })));
  assert.equal(peak, 3);
});

test('cachedKV: one fetch per document per request, own copies, writes forget', async () => {
  const kv = memoryKV();
  await kv.put('a', { n: 1 });
  let gets = 0;
  const counting = { ...kv, get: async (k) => { gets++; return kv.get(k); }, getMany: undefined };
  const c = cachedKV(counting);
  const [x, y] = await Promise.all([c.get('a'), c.get('a')]);
  assert.equal(gets, 1);
  x.value.n = 99; // changing one reader's copy changes nobody else's
  assert.equal((await c.get('a')).value.n, 1);
  assert.equal(y.value.n, 1);
  await c.put('a', { n: 2 }, { ifVersion: x.version });
  assert.equal((await c.get('a')).value.n, 2);
  assert.equal((await c.get('missing')), null);
  assert.equal((await c.getMany(['a', 'missing', 'a'])).map((d) => d?.value.n).join(), '2,,2');
  await assert.rejects(c.put('a', { n: 3 }, { ifVersion: 'stale' }), ConflictError);
});

test('Netlify storage that fails 1 call in 3 still gives the right answers, and writes are not doubled or lost', async () => {
  const fake = fakeNetlify();
  const k = flaky(fake.getStore({ name: 'data' }), 3);
  const kv = netlifyKV(k.store, FAST);
  const blobs = netlifyBlobs(flaky(fake.getStore({ name: 'packs' }), 3).store, FAST);
  for (let i = 0; i < 12; i++) await kv.put('k' + i, { i }, { ifVersion: null });
  for (let i = 0; i < 12; i++) assert.equal((await kv.get('k' + i)).value.i, i);
  assert.ok(k.failures() > 10);
  // a real conflict is still a conflict
  await assert.rejects(kv.put('k1', { i: 'other' }, { ifVersion: null }), ConflictError);
  const d = await kv.get('k2');
  await kv.put('k2', { i: 'new' }, { ifVersion: d.version });
  await assert.rejects(kv.put('k2', { i: 'again' }, { ifVersion: d.version }), ConflictError);
  assert.equal((await kv.get('k2')).value.i, 'new');
  await kv.delete('k3', { ifVersion: (await kv.get('k3')).version });
  assert.equal(await kv.get('k3'), null);
  await blobs.put('p/1', new Uint8Array([1, 2, 3]));
  await blobs.put('p/1', new Uint8Array([1, 2, 3]));
  assert.deepEqual([...(await blobs.get('p/1'))], [1, 2, 3]);
});

test('the whole server on storage that fails 1 call in 4: every request still answers, no 500s', async () => {
  const fake = fakeNetlify();
  const kv = netlifyKV(flaky(fake.getStore({ name: 'data' }), 4).store, FAST);
  const blobs = netlifyBlobs(flaky(fake.getStore({ name: 'packs' }), 4).store, FAST);
  const s = makeServer();
  s.handler = createHandler({ kv, blobs, config: { name: 'test', adminToken: 'deployer-token-0123456789', signupOpen: true } });
  const call = (method, path, token, body) => s.handler(new Request('https://pry.test' + path, { method, headers: { 'x-pry': '1', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) }), { ip: '9.9.9.9' });
  const su = await call('POST', '/api/signup', null, { name: 'ann' });
  assert.equal(su.status, 200);
  const token = (await su.json()).token;
  assert.equal((await call('POST', '/api/repos', token, { name: 'app', visibility: 'public' })).status, 201);
  const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => call('GET', ['/api/me', '/api/ping', '/api/r/ann/app/info', '/api/r/ann/app/refs', '/api/repos'][i % 5], token).then((r) => r.status)));
  assert.deepEqual([...new Set(statuses)], [200]);
});

test('an access token is refused over plain http (but not on localhost, or behind an https proxy)', async () => {
  const s = makeServer();
  const tok = await s.signup('ann');
  const via = (url, headers = {}) => s.handler(new Request(url, { headers: { authorization: 'Bearer ' + tok, ...headers } }), { ip: '1.2.3.4' });
  const plain = await via('http://pry.test/api/me');
  assert.equal(plain.status, 403);
  assert.match((await plain.json()).error, /https/);
  assert.equal((await via('http://localhost:8787/api/me')).status, 200);
  assert.equal((await via('http://pry.test/api/me', { 'x-forwarded-proto': 'https' })).status, 200);
  assert.equal((await via('https://pry.test/api/me')).status, 200);
  assert.equal((await s.handler(new Request('http://pry.test/api/ping'), { ip: '1.2.3.4' })).status, 200); // no token, nothing to protect
});

test('Netlify: stores are opened afresh for every request, so credentials from an earlier request are never reused', async () => {
  const { buildNetlifyHandler } = await import('../adapters/netlify/handler.js');
  const fake = fakeNetlify();
  let opened = 0;
  // each opened store stops working after a few calls, like a short-lived credential running out
  const getStore = (o) => {
    opened++;
    const s = fake.getStore(o);
    let calls = 0;
    return Object.fromEntries(Object.entries(s).map(([k, f]) => [k, typeof f === 'function' ? (...a) => { if (++calls > 40) throw new Error('credentials expired'); return f(...a); } : f]));
  };
  const h = buildNetlifyHandler({ PRY_ADMIN_TOKEN: 'a'.repeat(16) }, { getStore });
  for (let i = 0; i < 20; i++) {
    const r = await h(new Request('https://pry.test/api/ping'), { ip: '1.1.1.1' });
    assert.equal(r.status, 200, 'request ' + i);
  }
  assert.equal(opened, 40); // two stores per request, none kept
});
