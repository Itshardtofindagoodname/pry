import test from 'node:test';
import assert from 'node:assert/strict';
import { ConflictError, memoryKV, memoryBlobs } from '../core/kv.js';

test('put/get round trip returns a copy', async () => {
  const kv = memoryKV();
  assert.equal(await kv.get('a'), null);
  const v = await kv.put('a', { x: 1, y: [2] });
  const got = await kv.get('a');
  assert.deepEqual(got.value, { x: 1, y: [2] });
  assert.equal(got.version, v);
  got.value.x = 99; // mutating the copy must not change the store
  assert.equal((await kv.get('a')).value.x, 1);
});

test('ifVersion match succeeds with a new version, mismatch throws ConflictError', async () => {
  const kv = memoryKV();
  const v1 = await kv.put('a', 1);
  const v2 = await kv.put('a', 2, { ifVersion: v1 });
  assert.notEqual(v1, v2);
  await assert.rejects(kv.put('a', 3, { ifVersion: v1 }), ConflictError);
  assert.equal((await kv.get('a')).value, 2);
});

test('ifVersion:null only if absent', async () => {
  const kv = memoryKV();
  await kv.put('a', 1, { ifVersion: null });
  await assert.rejects(kv.put('a', 2, { ifVersion: null }), ConflictError);
  await assert.rejects(kv.put('b', 2, { ifVersion: 'nope' }), ConflictError);
});

test('delete, conditional delete, list by prefix', async () => {
  const kv = memoryKV();
  const v = await kv.put('p:1', 1);
  await kv.put('p:2', 2);
  await kv.put('q:1', 3);
  assert.deepEqual(await kv.list('p:'), ['p:1', 'p:2']);
  await assert.rejects(kv.delete('p:1', { ifVersion: 'stale' }), ConflictError);
  await kv.delete('p:1', { ifVersion: v });
  await kv.delete('missing');
  assert.deepEqual(await kv.list('p:'), ['p:2']);
});

test('50 concurrent puts with the version each read: exactly one wins per round', async () => {
  const kv = memoryKV();
  await kv.put('ctr', 0);
  for (let round = 0; round < 3; round++) {
    const res = await Promise.allSettled(Array.from({ length: 50 }, async (_, i) => {
      const cur = await kv.get('ctr');
      await new Promise((r) => setImmediate(r)); // let every contender read before anyone writes
      return kv.put('ctr', cur.value + 1, { ifVersion: cur.version });
    }));
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(res.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof ConflictError));
    assert.equal((await kv.get('ctr')).value, round + 1);
  }
});

test('blobs are immutable', async () => {
  const b = memoryBlobs();
  assert.equal(await b.get('k'), null);
  await b.put('k', new Uint8Array([1, 2, 3]));
  await b.put('k', new Uint8Array([1, 2, 3])); // same bytes: no-op
  await assert.rejects(b.put('k', new Uint8Array([9])));
  assert.deepEqual([...await b.get('k')], [1, 2, 3]);
  const copy = await b.get('k');
  copy[0] = 7; // caller cannot corrupt the stored bytes
  assert.deepEqual([...await b.get('k')], [1, 2, 3]);
  await b.delete('k');
  assert.equal(await b.get('k'), null);
});

test('getMany returns docs in key order (null for absent); kvGetMany falls back to get', async () => {
  const { kvGetMany } = await import('../core/kv.js');
  const kv = memoryKV();
  const v = await kv.put('a', 1);
  assert.deepEqual(await kv.getMany(['b', 'a']), [null, { value: 1, version: v }]);
  const { getMany, ...plain } = kv;
  assert.deepEqual(await kvGetMany(plain, ['a', 'b']), [{ value: 1, version: v }, null]);
  assert.deepEqual(await kvGetMany(kv, []), []);
});
