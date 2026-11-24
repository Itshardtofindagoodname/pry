import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { memoryKV, memoryBlobs } from '../core/kv.js';
import { writeObjs, WireError } from '../core/wire.js';
import { createObjectStore, NotFound, HashMismatch, TooMuch, MAX_PACKS } from '../core/objects.js';

const R = 'a1'.repeat(16), R1 = 'b2'.repeat(16), RA = 'c3'.repeat(16), RB = 'd4'.repeat(16), RO = 'e5'.repeat(16);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const obj = (s) => { const data = Buffer.from(s); return { hash: sha(data), data }; };

// Counts storage commands: a getMany call is ONE command however many keys it reads.
function spyKV({ many = true } = {}) {
  const kv = memoryKV();
  const n = { get: 0, getMany: 0, put: 0 };
  const s = { ...kv, get: (k) => (n.get++, kv.get(k)), put: (k, v, o) => (n.put++, kv.put(k, v, o)), getMany: (ks) => (n.getMany++, kv.getMany(ks)) };
  if (!many) delete s.getMany;
  return { n, kv: s };
}
const reads = (n) => n.get + n.getMany;
function spyBlobs() {
  const b = memoryBlobs();
  const n = { put: 0, get: 0 }, keys = new Map();
  return { n, keys, blobs: { ...b, put: (k, v) => (n.put++, keys.set(k, Uint8Array.from(v)), b.put(k, v)), get: (k) => (n.get++, b.get(k)) } };
}
function setup() {
  const k = spyKV(), b = spyBlobs();
  return { ...k, ...b, kvN: k.n, blobN: b.n, store: createObjectStore({ kv: k.kv, blobs: b.blobs }) };
}

test('put two, missing of three returns only the unknown; get returns identical bytes; body stored verbatim', async () => {
  const { store, blobN, keys } = setup();
  const a = obj('alpha'), b = obj('beta'), c = obj('gamma');
  const body = writeObjs([a, b]);
  const res = await store.put(R1, body);
  assert.deepEqual(res, { stored: 2, bytes: body.length }); // quota = stored blob size
  assert.equal(blobN.put, 1);
  assert.deepEqual([...keys.keys()], [`r/${R1}/${sha(body)}.pack`]);
  assert.deepEqual(Buffer.from([...keys.values()][0]), Buffer.from(body));
  assert.deepEqual(await store.missing(R1, [a.hash, b.hash, c.hash]), [c.hash]);
  const got = await store.get(R1, [b.hash, a.hash]);
  assert.deepEqual(got.map((o) => Buffer.from(o.data).toString()), ['beta', 'alpha']);
  assert.equal(await store.has(R1, a.hash), true);
  assert.equal(await store.has(R1, c.hash), false);
  await assert.rejects(store.get(R1, [c.hash]), NotFound);
});

test('identical re-upload stores no second blob and does not charge', async () => {
  const { store, blobN } = setup();
  const body = writeObjs([obj('x'), obj('y')]);
  await store.put(R, body);
  let charged = 0;
  assert.deepEqual(await store.put(R, body, { charge: async (n) => { charged += n; } }), { stored: 0, bytes: 0 });
  assert.equal(blobN.put, 1);
  assert.equal(charged, 0);
});

test('one wrong hash among 10: rejected, nothing stored, nothing charged', async () => {
  const { store, kv, blobN } = setup();
  const objs = Array.from({ length: 10 }, (_, i) => obj('o' + i));
  objs[6] = { hash: objs[6].hash, data: Buffer.from('tampered') };
  let charged = 0;
  await assert.rejects(store.put(R, writeObjs(objs), { charge: async (n) => { charged += n; } }), (e) => e instanceof HashMismatch && e instanceof WireError && e.status === 400);
  assert.equal(blobN.put, 0);
  assert.equal(charged, 0);
  assert.deepEqual(await kv.list(''), []);
});

test('repo A cannot read repo B objects', async () => {
  const { store } = setup();
  const a = obj('secret');
  await store.put(RB, writeObjs([a]));
  await assert.rejects(store.get(RA, [a.hash]), (e) => e instanceof NotFound && e.status === 404 && e.hash === a.hash);
  assert.deepEqual(await store.missing(RA, [a.hash]), [a.hash]);
  assert.equal(await store.has(RA, a.hash), false);
});

test('charge happens before the blob write; refund when the blob write or index update fails', async () => {
  const kv = memoryKV(), b = memoryBlobs();
  const log = [];
  const blobs = { ...b, put: async () => { log.push('blob'); throw new Error('blob down'); } };
  const store = createObjectStore({ kv, blobs });
  const opts = { charge: async (n) => log.push('charge ' + n), refund: async (n) => log.push('refund ' + n) };
  const body = writeObjs([obj('abc')]);
  await assert.rejects(store.put(R, body, opts), /blob down/);
  assert.deepEqual(log, [`charge ${body.length}`, 'blob', `refund ${body.length}`]);
  assert.deepEqual(await kv.list(''), []);

});

test('a failure on the 3rd index-shard write keeps the charge (objects may already be indexed)', async () => {
  const kv = memoryKV();
  let shardWrites = 0;
  const flaky = { ...kv, put: async (k, v, o) => { if (k.startsWith('ix:') && ++shardWrites === 3) throw new Error('kv down'); return kv.put(k, v, o); } };
  const store = createObjectStore({ kv: flaky, blobs: memoryBlobs() });
  const log = [];
  const objs = Array.from({ length: 200 }, (_, i) => obj('s' + i)); // spans all 16 shards
  await assert.rejects(store.put(R, writeObjs(objs), { charge: async (n) => log.push('charge ' + n), refund: async (n) => log.push('refund ' + n) }), /kv down/);
  assert.equal(log.length, 1);
  assert.match(log[0], /^charge /);
  assert.equal(shardWrites, 3);
  // M1: the pack is counted even though indexing failed, so usage equals what was charged.
  assert.equal(await store.usage(R), Number(log[0].split(' ')[1]));
  // Re-sending the same body finishes the index and is not charged a second time.
  const again = await store.put(R, writeObjs(objs), { charge: async (n) => log.push('charge ' + n) });
  assert.equal(again.bytes, 0);
  assert.equal(log.length, 1);
  assert.deepEqual(await store.missing(R, objs.map((o) => o.hash)), []);
});

test('a failed pack-list write refunds and indexes nothing', async () => {
  const kv = memoryKV();
  const flaky = { ...kv, put: async (k, v, o) => { if (k.startsWith('packs:')) throw new Error('kv down'); return kv.put(k, v, o); } };
  const store = createObjectStore({ kv: flaky, blobs: memoryBlobs() });
  const log = [];
  await assert.rejects(store.put(R, writeObjs([obj('q')]), { charge: async (n) => log.push('c' + n), refund: async (n) => log.push('r' + n) }), /kv down/);
  assert.equal(log.length, 2);
  assert.equal(log[0].slice(1), log[1].slice(1));
  assert.deepEqual(await kv.list(''), []);
});

// Regression (review I3): re-sending big existing objects next to a tiny new one used to store them for free.
test('quota: every stored blob is charged its full size; charges always equal usage()', async () => {
  const { store, blobN } = setup();
  let charged = 0;
  const opts = { charge: async (n) => { charged += n; }, refund: async (n) => { charged -= n; } };
  const big = { data: randomBytes(1 << 18) };
  big.hash = sha(big.data);
  await store.put(R, writeObjs([big]), opts);
  for (let i = 0; i < 5; i++) await store.put(R, writeObjs([obj('tiny' + i), big]), opts);
  assert.equal(blobN.put, 6);
  assert.ok(charged > 6 * (1 << 18));
  assert.equal(charged, await store.usage(R));
  // A different body whose objects are all already indexed: no blob, no charge.
  assert.deepEqual(await store.put(R, writeObjs([obj('tiny1'), obj('tiny0')]), opts), { stored: 0, bytes: 0 });
  assert.equal(blobN.put, 6);
  assert.equal(charged, await store.usage(R));
});

test('duplicate hashes in one upload are refused; nothing stored or charged', async () => {
  const { store, blobN, kv } = setup();
  const a = obj('dup');
  let charged = 0;
  await assert.rejects(store.put(R, writeObjs([a, obj('x'), a]), { charge: async (n) => { charged += n; } }), (e) => e instanceof WireError && e.status === 400);
  assert.equal(blobN.put, 0);
  assert.equal(charged, 0);
  assert.deepEqual(await kv.list(''), []);
});

test('two concurrent identical puts: charged once in total', async () => {
  const { store } = setup();
  const body = writeObjs([obj('same1'), obj('same2')]);
  let charged = 0;
  const opts = { charge: async (n) => { charged += n; await new Promise(setImmediate); }, refund: async (n) => { charged -= n; } };
  await Promise.all([store.put(R, body, opts), store.put(R, body, opts)]);
  assert.equal(charged, body.length);
  assert.equal(await store.usage(R), body.length);
});

// Regression (review I4): one get could force a download per requested hash.
test('get downloads each pack once and refuses to touch more than MAX_PACKS packs', async () => {
  const { store, blobN } = setup();
  const packs = Array.from({ length: MAX_PACKS + 1 }, (_, k) => Array.from({ length: 50 }, (_, i) => obj(`p${k}-${i}`)));
  for (const p of packs) await store.put(R, writeObjs(p));
  const inter = [];
  for (let i = 0; i < 50; i++) for (let k = 0; k < 3; k++) inter.push(packs[k][i].hash);
  blobN.get = 0;
  assert.equal((await store.get(R, inter)).length, 150);
  assert.equal(blobN.get, 3);
  blobN.get = 0;
  await assert.rejects(store.get(R, packs.map((p) => p[0].hash)), (e) => e instanceof TooMuch && e.status === 413);
  assert.equal(blobN.get, 0); // refused before downloading anything
});

test('get refuses to decode more than 64 MiB in one request', async () => {
  const { store } = setup();
  const pads = [0, 1, 2].map((k) => { const d = Buffer.alloc(30 << 20, k); return { hash: sha(d), data: d }; });
  const small = [0, 1, 2].map((k) => obj('s' + k));
  for (let k = 0; k < 3; k++) await store.put(R, writeObjs([small[k], pads[k]]));
  assert.equal((await store.get(R, small.slice(0, 2).map((o) => o.hash))).length, 2);
  await assert.rejects(store.get(R, small.map((o) => o.hash)), (e) => e instanceof TooMuch);
});

test('repo ids must be hex', async () => {
  const { store } = setup();
  for (const bad of ['R', '../x', 'A1'.repeat(8), 'a'.repeat(15), 'a'.repeat(65), undefined]) {
    await assert.rejects(store.missing(bad, []), /bad repo id/);
    await assert.rejects(store.put(bad, writeObjs([obj('x')])), /bad repo id/);
  }
});

test('a refused charge stores nothing', async () => {
  const { store, blobN, kv } = setup();
  await assert.rejects(store.put(R, writeObjs([obj('abc')]), { charge: async () => { throw Object.assign(new Error('over quota'), { status: 413 }); } }), /over quota/);
  assert.equal(blobN.put, 0);
  assert.deepEqual(await kv.list(''), []);
});

test('usage equals stored body sizes', async () => {
  const { store } = setup();
  const b1 = writeObjs([obj('1'), obj('2')]), b2 = writeObjs([obj('3')]);
  await store.put(R, b1);
  await store.put(R, b2);
  await store.put(R, b2);
  assert.equal(await store.usage(R), b1.length + b2.length);
  assert.equal(await store.usage(RO), 0);
});

test('sharded index: 500 random objects over 40 packs', async () => {
  const { store } = setup();
  const all = Array.from({ length: 500 }, () => { const d = randomBytes(1 + (Math.random() * 200) | 0); return { hash: sha(d), data: d }; });
  for (let i = 0; i < 40; i++) {
    const part = all.filter((_, j) => j % 40 === i);
    const extra = all[(i * 7 + 3) % 500];
    if (!part.includes(extra)) part.push(extra); // overlap with other packs
    await store.put(R, writeObjs(part));
  }
  const unknown = Array.from({ length: 50 }, () => sha(randomBytes(8)));
  assert.deepEqual(await store.missing(R, [...all.map((o) => o.hash), ...unknown]), unknown);
  const pick = all.filter((_, j) => j % 40 < 8 && j % 3 === 0); // objects from 8 packs: the per-request limit
  const got = await store.get(R, pick.map((o) => o.hash));
  got.forEach((o, i) => assert.deepEqual(Buffer.from(o.data), pick[i].data));
});

test('get re-hashes content and never returns damaged bytes', async () => {
  const kv = memoryKV(), b = memoryBlobs();
  const store = createObjectStore({ kv, blobs: b });
  const a = obj('good');
  const body = writeObjs([a]);
  await store.put(R, body);
  // Swap the stored pack for one claiming the same hash with other bytes.
  const evil = writeObjs([{ hash: a.hash, data: Buffer.from('evil') }]);
  const tampered = { ...b, get: async () => evil };
  await assert.rejects(createObjectStore({ kv, blobs: tampered }).get(R, [a.hash]), /damaged/);
});

test('KV command cost with getMany: every verb reads in ONE command; put writes <= 18', async (t) => {
  const { store, kvN } = setup();
  const objs = Array.from({ length: 1000 }, (_, i) => obj('n' + i));
  const cost = async (f) => { Object.assign(kvN, { get: 0, getMany: 0, put: 0 }); await f(); return { ...kvN }; };
  const put = await cost(() => store.put(R, writeObjs(objs)));
  assert.deepEqual([reads(put), put.get], [1, 0]);
  assert.ok(put.put <= 18, `put writes ${put.put}`);
  const miss = await cost(() => store.missing(R, objs.map((o) => o.hash)));
  assert.deepEqual(miss, { get: 0, getMany: 1, put: 0 });
  const get = await cost(() => store.get(R, objs.slice(0, 100).map((o) => o.hash)));
  assert.deepEqual(get, { get: 0, getMany: 1, put: 0 });
  const has = await cost(() => store.has(R, objs[0].hash));
  assert.equal(reads(has), 1);
  const again = await cost(() => store.put(R, writeObjs(objs)));
  assert.deepEqual(again, { get: 0, getMany: 1, put: 0 });
  t.diagnostic(`kv commands: put(1000 new) ${reads(put)} read + ${put.put} writes; re-put ${reads(again)} read; missing(1000) ${reads(miss)}; get(100) ${reads(get)}; has ${reads(has)}`);
});

test('without getMany the store falls back to plain gets and stays correct', async () => {
  const k = spyKV({ many: false });
  const store = createObjectStore({ kv: k.kv, blobs: memoryBlobs() });
  const objs = Array.from({ length: 300 }, (_, i) => obj('f' + i));
  await store.put(R, writeObjs(objs.slice(0, 200)));
  k.n.get = 0;
  const unknown = objs.slice(200).map((o) => o.hash);
  assert.deepEqual(await store.missing(R, objs.map((o) => o.hash)), unknown);
  assert.ok(k.n.get <= 16 && k.n.getMany === 0, JSON.stringify(k.n));
  assert.deepEqual(Buffer.from((await store.get(R, [objs[5].hash]))[0].data), objs[5].data);
});

test('bad input is refused', async () => {
  const { store } = setup();
  await assert.rejects(store.missing(R, ['nothex']), WireError);
  await assert.rejects(store.missing(R, Array(4097).fill('0'.repeat(64))), WireError);
  await assert.rejects(store.put(R, new Uint8Array([1, 2, 3])), WireError);
});
