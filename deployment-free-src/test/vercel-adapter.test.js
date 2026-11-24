import test from 'node:test';
import assert from 'node:assert/strict';
import { upstashKV } from '../adapters/vercel/upstash.js';
import { vercelBlobs } from '../adapters/vercel/blobs.js';
import { buildHandler } from '../adapters/vercel/handler.js';
import { ConflictError } from '../core/kv.js';
import { fakeUpstash, fakeSdk } from './fakes.js';

const mk = () => { const f = fakeUpstash(); return { f, kv: upstashKV({ url: 'https://redis.example', token: 'tok', fetchImpl: f.fetchImpl }) }; };

test('upstash kv: get, put, version, getMany, list, delete', async () => {
  const { kv } = mk();
  assert.equal(await kv.get('a'), null);
  const v1 = await kv.put('a', { n: 1 });
  assert.deepEqual(await kv.get('a'), { value: { n: 1 }, version: v1 });
  await kv.put('b:1', [1]); await kv.put('b:2', [2]); await kv.put('c', 'x');
  assert.deepEqual(await kv.list('b:'), ['b:1', 'b:2']);
  const many = await kv.getMany(['a', 'zz', 'c']);
  assert.equal(many[0].value.n, 1); assert.equal(many[1], null); assert.equal(many[2].value, 'x');
  await kv.delete('a');
  assert.equal(await kv.get('a'), null);
  await kv.delete('never-existed'); // fine without a version
});

test('upstash kv: compare-and-swap rules match memoryKV', async () => {
  const { kv } = mk();
  await kv.put('k', 1, { ifVersion: null });
  await assert.rejects(kv.put('k', 2, { ifVersion: null }), ConflictError);
  const { version } = await kv.get('k');
  const v2 = await kv.put('k', 2, { ifVersion: version });
  assert.notEqual(v2, version);
  await assert.rejects(kv.put('k', 3, { ifVersion: version }), ConflictError);
  await assert.rejects(kv.put('missing', 3, { ifVersion: 'nope' }), ConflictError);
  await assert.rejects(kv.delete('k', { ifVersion: version }), ConflictError);
  await kv.delete('k', { ifVersion: v2 });
  assert.equal(await kv.get('k'), null);
  await assert.rejects(kv.delete('k', { ifVersion: v2 }), ConflictError);
});

test('upstash kv: 50 racing writers with the same version, exactly one wins', async () => {
  const { kv } = mk();
  await kv.put('r', 0);
  const { version } = await kv.get('r');
  const res = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => kv.put('r', i, { ifVersion: version })));
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
});

test('upstash kv: rate-limit counters expire, other keys do not; weird prefixes are escaped', async () => {
  const { f, kv } = mk();
  await kv.put('rl:auth:1.2.3.4', { n: 1 });
  await kv.put('user:ann', {});
  assert.equal(f.ttl.get('rl:auth:1.2.3.4'), 3600);
  assert.equal(f.ttl.get('user:ann'), 0);
  await kv.list('a*b[c]');
  const scan = f.log.find((c) => c[0] === 'SCAN');
  assert.equal(scan[scan.indexOf('MATCH') + 1], 'a\\*b\\[c\\]*');
});

test('upstash kv: refuses to start without credentials or over plain http; errors never echo the reply', async () => {
  assert.throws(() => upstashKV({ url: '', token: '' }), /not connected/);
  assert.throws(() => upstashKV({ url: 'http://redis.example', token: 't' }), /https/);
  const kv = upstashKV({ url: 'https://redis.example', token: 'tok', fetchImpl: async () => new Response('{"error":"WRONGPASS secret-detail"}', { status: 401 }) });
  await assert.rejects(kv.get('x'), (e) => /redis GET failed \(401\)/.test(e.message) && !/secret-detail/.test(e.message));
});

test('blobs: private put, get, idempotent re-put, missing, delete', async () => {
  const sdk = fakeSdk();
  const b = vercelBlobs(sdk);
  await b.put('r/x/1.pack', new Uint8Array([9, 8, 7]));
  await b.put('r/x/1.pack', new Uint8Array([9, 8, 7])); // same pack uploaded twice is fine
  assert.deepEqual([...await b.get('r/x/1.pack')], [9, 8, 7]);
  assert.equal(await b.get('r/x/none.pack'), null);
  await b.delete('r/x/1.pack');
  await b.delete('r/x/1.pack'); // deleting twice is fine
  await assert.rejects(vercelBlobs({ ...sdk, put: async () => { throw new Error('quota exceeded'); } }).put('k', new Uint8Array(1)), /quota/);
});

test('handler: refuses everything until the admin token and storage are set', async () => {
  const noToken = buildHandler({}, {});
  const r = await noToken(new Request('https://x.vercel.app/api/ping'), { ip: '1.1.1.1' });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /PRY_ADMIN_TOKEN/);
  const noRedis = buildHandler({ PRY_ADMIN_TOKEN: 'a'.repeat(16) }, { sdk: fakeSdk() });
  const r2 = await noRedis(new Request('https://x.vercel.app/api/ping'), { ip: '1.1.1.1' });
  assert.equal(r2.status, 503);
  assert.match((await r2.json()).error, /not connected/);
});

test('handler: a full session on the fakes, and the self-test', async () => {
  const f = fakeUpstash();
  const env = { PRY_ADMIN_TOKEN: 'deployer-token-0123456789', KV_REST_API_URL: 'https://redis.example', KV_REST_API_TOKEN: 'tok', PRY_ORG_NAME: 'My Pry' };
  const h = buildHandler(env, { sdk: fakeSdk(), fetchImpl: f.fetchImpl });
  const call = (method, path, { token, body } = {}) => h(new Request('https://x.vercel.app' + path, {
    method, headers: { 'x-pry': '1', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), { ip: '9.9.9.9' });
  const ping = await (await call('GET', '/api/ping')).json();
  assert.deepEqual([ping.free, ping.name, ping.signup, ping.maxBody], [1, 'My Pry', true, 4194304]);
  const su = await call('POST', '/api/signup', { body: { name: 'ann' } });
  assert.equal(su.status, 200);
  const { token } = await su.json();
  assert.equal((await (await call('GET', '/api/me', { token })).json()).user.name, 'ann');
  assert.equal((await call('POST', '/api/folders', { token, body: { parent: 'ann', name: 'docs' } })).status, 201);
  assert.equal((await call('GET', '/api/admin/selftest', { token })).status, 403, 'a normal user cannot run the self-test');
  const st = await (await call('GET', '/api/admin/selftest', { token: env.PRY_ADMIN_TOKEN })).json();
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.checks.length, 3);
  // no secret ever shows up in the stored documents
  assert.ok(![...f.data.values()].some((v) => v.includes(token)), 'tokens are stored only as hashes');
});
