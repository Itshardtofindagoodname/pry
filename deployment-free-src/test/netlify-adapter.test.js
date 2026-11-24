import test from 'node:test';
import assert from 'node:assert/strict';
import { netlifyKV, netlifyBlobs } from '../adapters/netlify/blobs.js';
import { buildNetlifyHandler } from '../adapters/netlify/handler.js';
import { ConflictError } from '../core/kv.js';
import { fakeNetlify } from './fakes-netlify.js';

const mk = () => { const f = fakeNetlify(); const store = f.getStore({ name: 'd' }); return { store, kv: netlifyKV(store) }; };

test('netlify kv: get, put, version, getMany, list, delete', async () => {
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
  await kv.delete('never-existed');
});

test('netlify kv: compare-and-swap rules match memoryKV, including delete with a version', async () => {
  const { kv } = mk();
  await kv.put('k', 1, { ifVersion: null });
  await assert.rejects(kv.put('k', 2, { ifVersion: null }), ConflictError);
  const { version } = await kv.get('k');
  const v2 = await kv.put('k', 2, { ifVersion: version });
  assert.notEqual(v2, version);
  await assert.rejects(kv.put('k', 3, { ifVersion: version }), ConflictError);
  await assert.rejects(kv.put('missing', 3, { ifVersion: '"nope"' }), ConflictError);
  await assert.rejects(kv.delete('k', { ifVersion: version }), ConflictError);
  await kv.delete('k', { ifVersion: v2 });
  assert.equal(await kv.get('k'), null, 'a deleted document reads as absent');
  assert.deepEqual(await kv.list('k'), [], 'and is not listed');
  await assert.rejects(kv.delete('k', { ifVersion: v2 }), ConflictError);
  // it can be created again, exactly once
  await kv.put('k', 'again', { ifVersion: null });
  await assert.rejects(kv.put('k', 'twice', { ifVersion: null }), ConflictError);
  assert.equal((await kv.get('k')).value, 'again');
});

test('netlify kv: 50 racing writers with the same version, exactly one wins; 50 racing creators too', async () => {
  const { kv } = mk();
  await kv.put('r', 0);
  const { version } = await kv.get('r');
  const res = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => kv.put('r', i, { ifVersion: version })));
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
  const cre = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => kv.put('new', i, { ifVersion: null })));
  assert.equal(cre.filter((x) => x.status === 'fulfilled').length, 1);
});

test('netlify kv: two creators racing after a delete cannot both win', async () => {
  const { kv } = mk();
  await kv.put('x', 1);
  const { version } = await kv.get('x');
  await kv.delete('x', { ifVersion: version }); // leaves a marker
  const res = await Promise.allSettled([kv.put('x', 'A', { ifVersion: null }), kv.put('x', 'B', { ifVersion: null })]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(['A', 'B'].includes((await kv.get('x')).value));
});

test('netlify kv: sweep removes old counters only', async () => {
  const { store, kv } = mk();
  const now = 1_000_000_000_000;
  const day = Math.floor(now / 86_400_000);
  await kv.put(`pl:ann:${day}`, { n: 1 }); await kv.put(`pl:ann:${day - 5}`, { n: 9 });
  await kv.put('rl:auth:1.2.3.4', { start: now - 10_000, n: 1 }); await kv.put('rl:auth:5.6.7.8', { start: now - 7_200_000, n: 1 });
  await kv.put('user:ann', {});
  await kv.sweep(now);
  assert.deepEqual([...store.raw.keys()].sort(), [`pl:ann:${day}`, 'rl:auth:1.2.3.4', 'user:ann']);
});

test('netlify blobs: write, read, same bytes again is fine, different bytes or a failed write is not', async () => {
  const f = fakeNetlify();
  const store = f.getStore({ name: 'p' });
  const b = netlifyBlobs(store);
  await b.put('r/x/1.pack', new Uint8Array([9, 8, 7]));
  await b.put('r/x/1.pack', new Uint8Array([9, 8, 7]));
  assert.deepEqual([...await b.get('r/x/1.pack')], [9, 8, 7]);
  assert.equal(await b.get('r/x/none.pack'), null);
  await assert.rejects(b.put('r/x/1.pack', new Uint8Array([1, 1, 1])), /could not store/);
  await assert.rejects(netlifyBlobs({ ...store, set: async () => { throw new Error('quota'); } }).put('k', new Uint8Array(1)), /quota/);
  await assert.rejects(netlifyBlobs({ ...store, set: async () => ({ modified: false }) }).put('other', new Uint8Array(1)), /could not store/, 'not modified and not there is not stored');
  await b.delete('r/x/1.pack');
  assert.equal(await b.get('r/x/1.pack'), null);
});

test('handler: refuses everything until the admin token and storage are set', async () => {
  const noToken = buildNetlifyHandler({}, {});
  const r = await noToken(new Request('https://x.netlify.app/api/ping'), { ip: '1.1.1.1' });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /PRY_ADMIN_TOKEN/);
  const broken = buildNetlifyHandler({ PRY_ADMIN_TOKEN: 'a'.repeat(16) }, { getStore: () => { throw new Error('no blobs context'); } });
  const r2 = await broken(new Request('https://x.netlify.app/api/ping'), { ip: '1.1.1.1' });
  assert.equal(r2.status, 503);
  assert.match((await r2.json()).error, /Storage is not available/);
});

test('handler: a full session on the fakes, and the self-test', async () => {
  const f = fakeNetlify();
  const env = { PRY_ADMIN_TOKEN: 'deployer-token-0123456789', PRY_ORG_NAME: 'My Pry' };
  const h = buildNetlifyHandler(env, { getStore: f.getStore });
  const call = (method, path, { token, body } = {}) => h(new Request('https://x.netlify.app' + path, {
    method, headers: { 'x-pry': '1', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), { ip: '9.9.9.9' });
  const ping = await (await call('GET', '/api/ping')).json();
  assert.deepEqual([ping.free, ping.name, ping.signup, ping.maxBody], [1, 'My Pry', true, 3.5 * 2 ** 20]);
  const su = await call('POST', '/api/signup', { body: { name: 'ann' } });
  assert.equal(su.status, 200);
  const { token } = await su.json();
  assert.equal((await (await call('GET', '/api/me', { token })).json()).user.name, 'ann');
  assert.equal((await call('POST', '/api/folders', { token, body: { parent: 'ann', name: 'docs' } })).status, 201);
  assert.equal((await call('GET', '/api/admin/selftest', { token })).status, 403);
  const st = await (await call('GET', '/api/admin/selftest', { token: env.PRY_ADMIN_TOKEN })).json();
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.checks.length, 3);
  const stored = [...f.stores.values()].flatMap((s) => [...s.raw.values()]).map((v) => v.text ?? '').join('');
  assert.ok(!stored.includes(token), 'tokens are stored only as hashes');
});

test('the home page is still the app when the function cannot start; other paths still say what is wrong', async () => {
  globalThis.__PRY_SHELL__ = '<!doctype html><title>Pry</title>';
  try {
    const h = buildNetlifyHandler({}); // no admin token
    const home = await h(new Request('https://x.test/'), {});
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<title>Pry<\/title>/);
    assert.equal((await h(new Request('https://x.test/api/me'), {})).status, 503);
  } finally { delete globalThis.__PRY_SHELL__; }
});
