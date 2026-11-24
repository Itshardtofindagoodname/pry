// Fixes from the final security review: purge frees storage, uploads per day are limited, a failed blob write is never
// reported as stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer, snapshot, push } from './helpers.js';
import { vercelBlobs } from '../adapters/vercel/blobs.js';

test('deleted projects are really erased once their trash time is over, and their quota comes back', async () => {
  const s = makeServer({ trashDays: 0, purgeEveryMs: 0 }); // trash expires at once
  const tok = await s.signup('ann');
  const mk = async (name) => { const r = await s.j('POST', '/api/repos', { token: tok, body: { parent: 'ann', name } }); assert.equal(r.status, 201, r.text); };
  await mk('old');
  await push(s, tok, 'ann/old', snapshot({ 'a.txt': 'x'.repeat(5000) }));
  const repoId = (await s.kv.get('alias:ann/old')).value.id;
  assert.ok(s.blobs.keys().some((k) => k.startsWith(`r/${repoId}/`)), 'the pack is stored before deleting');
  assert.equal((await s.j('DELETE', '/api/node/ann/old', { token: tok })).status, 200);
  await mk('new'); // creating something triggers the (at most hourly) purge
  assert.equal((await s.j('GET', '/api/r/ann/old/-/refs', { token: tok })).status, 404);
  assert.ok(!s.blobs.keys().some((k) => k.startsWith(`r/${repoId}/`)), 'its packs are erased');
  assert.ok(!s.kv.keys().some((k) => k.includes(repoId) && /^(packs|refs|vc|meta|ix):/.test(k)), 'its documents are erased');
});

test('one account can only send so many upload requests a day', async () => {
  const s = makeServer({ putsPerDay: 3 });
  const tok = await s.signup('bob');
  await s.j('POST', '/api/repos', { token: tok, body: { parent: 'bob', name: 'rr' } });
  const codes = [];
  for (let i = 0; i < 5; i++) {
    const snap = snapshot({ [`f${i}.txt`]: 'content ' + i });
    const r = await s.call('POST', '/api/r/bob/rr/-/put', { token: tok, body: new Uint8Array((await import('./helpers.js')).writeObjs(snap.objs)) });
    codes.push(r.status);
  }
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

test('a failed blob write is never taken for "already stored"', async () => {
  const store = new Map();
  const sdk = {
    async put(key, body) { if (store.has(key)) throw new Error('This blob already exists'); store.set(key, Buffer.from(body)); },
    async get(key) { const b = store.get(key); return b ? { statusCode: 200, stream: new Response(b).body } : null; },
    async del(key) { store.delete(key); },
  };
  const b = vercelBlobs(sdk);
  await b.put('k', new Uint8Array([1, 2]));
  await b.put('k', new Uint8Array([1, 2])); // really already there: fine
  await assert.rejects(b.put('k', new Uint8Array([9, 9])), /already exists/, 'different bytes under the same name are an error');
  const broken = vercelBlobs({ ...sdk, async put() { throw new Error('This store does not exist.'); } });
  await assert.rejects(broken.put('new-key', new Uint8Array([5])), /store does not exist/, 'the message is not trusted');
});
