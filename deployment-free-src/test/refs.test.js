import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { memoryKV, memoryBlobs } from '../core/kv.js';
import { writeObjs } from '../core/wire.js';
import { createObjectStore, NotFound, MAX_PACKS } from '../core/objects.js';
import { updateRef, getRefs, ancestors, parseCommit, parseTree, validRefName, checkJson, ZERO } from '../core/refs.js';
import { readdirSync, readFileSync } from 'node:fs';

const R = 'a1'.repeat(16);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const enc = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o));

function repo() {
  const kv = memoryKV(), blobs = memoryBlobs();
  const objects = createObjectStore({ kv, blobs });
  const pending = [];
  const add = (o) => { const data = enc(o); const hash = sha(data); pending.push({ hash, data }); return hash; };
  const flush = async () => { if (pending.length) await objects.put(R, writeObjs(pending.splice(0))); };
  // A commit whose tree holds file f.txt (chunk) and dir sub/ holding deep.txt (deep chunk).
  const commit = (label, parents = [], { skipDeep = false } = {}) => {
    const chunk = add('chunk ' + label);
    const deepData = enc('deep ' + label);
    const deep = sha(deepData);
    if (!skipDeep) pending.push({ hash: deep, data: deepData });
    const sub = add({ f: [{ n: 'deep.txt', m: 420, s: deepData.length, c: [deep] }] });
    const tree = add({ d: [{ n: 'sub', h: sub }], f: [{ n: 'f.txt', m: 420, s: 5, c: [chunk] }] });
    return { hash: add({ tree, parents, author: 'a', time: 1, msg: label }), deep, deepData };
  };
  const up = (o) => updateRef({ kv, objects, repoId: R, kind: 'lanes', name: 'main', old: ZERO, force: false, level: 'write', archived: false, ...o });
  return { kv, blobs, objects, add, flush, commit, up, refs: () => getRefs(kv, R) };
}
const status = (s, re) => (e) => e.status === s && (!re || re.test(e.message));

test('create lane, fast-forward, non-fast-forward, force rules', async () => {
  const r = repo();
  const c1 = r.commit('1').hash;
  const c2 = r.commit('2', [c1]).hash;
  const x = r.commit('x', [c1]).hash;
  await r.flush();
  assert.deepEqual(await r.refs(), { lanes: {}, marks: {}, default: 'main' });
  await r.up({ new: c1 });
  assert.equal((await r.refs()).lanes.main, c1);
  await r.up({ old: c1, new: c2 });
  assert.equal((await r.refs()).lanes.main, c2);
  await assert.rejects(r.up({ old: c2, new: x }), status(409, /not a fast-forward/));
  await assert.rejects(r.up({ old: c2, new: x, force: true }), status(403));
  await r.up({ old: c2, new: x, force: true, level: 'admin' });
  assert.equal((await r.refs()).lanes.main, x);
  await assert.rejects(r.up({ old: c1, new: c2 }), status(409, /moved on the remote/));
});

test('marks are not fast-forward checked; bad kind refused', async () => {
  const r = repo();
  const a = r.commit('a').hash, b = r.commit('b').hash;
  await r.flush();
  await r.up({ kind: 'marks', name: 'v1', new: a });
  await r.up({ kind: 'marks', name: 'v1', old: a, new: b });
  assert.equal((await r.refs()).marks.v1, b);
  await assert.rejects(r.up({ kind: 'heads', new: a }), status(400, /bad ref kind/));
});

test('delete with zero new: stale old 409 unless admin force', async () => {
  const r = repo();
  const c1 = r.commit('1').hash;
  await r.flush();
  await r.up({ new: c1 });
  await assert.rejects(r.up({ old: ZERO, new: ZERO }), status(409));
  await r.up({ old: c1, new: ZERO });
  assert.deepEqual((await r.refs()).lanes, {});
  await r.up({ new: c1 });
  await r.up({ old: ZERO, new: ZERO, force: true, level: 'admin' });
  assert.deepEqual((await r.refs()).lanes, {});
  await assert.rejects(r.up({ new: ZERO }), status(400, /does not exist/));
});

test('missing chunk deep in a tree is rejected; ok once uploaded', async () => {
  const r = repo();
  const c = r.commit('1', [], { skipDeep: true });
  await r.flush();
  await assert.rejects(r.up({ new: c.hash }), status(400, /incomplete upload/));
  assert.deepEqual((await r.refs()).lanes, {});
  await r.objects.put(R, writeObjs([{ hash: c.deep, data: c.deepData }]));
  await r.up({ new: c.hash });
});

test('missing chunk in an ancestor commit is rejected', async () => {
  const r = repo();
  const c1 = r.commit('1', [], { skipDeep: true });
  const c2 = r.commit('2', [c1.hash]);
  await r.flush();
  await assert.rejects(r.up({ new: c2.hash }), status(400, /incomplete upload/));
});

test('missing target commit 400; archived 403; reader 403; bad names 400', async () => {
  const r = repo();
  const c = r.commit('1').hash;
  await r.flush();
  await assert.rejects(r.up({ new: sha('nope') }), status(400, /target moment/));
  await assert.rejects(r.up({ new: c, archived: true }), status(403));
  await assert.rejects(r.up({ new: c, archived: true, level: 'admin' }), status(403));
  await assert.rejects(r.up({ new: c, level: 'read' }), status(403));
  await assert.rejects(r.up({ new: c, level: undefined }), status(403));
  for (const n of ['', '-x', 'a..b', 'a//b', 'x/', 'x.lock', '.x', 'a b', 'aé', '/x', 'x'.repeat(256), 5]) {
    await assert.rejects(r.up({ name: n, new: c }), status(400), String(n));
  }
  await assert.rejects(r.up({ old: 'zz', new: c }), status(400));
  assert.deepEqual((await r.refs()).lanes, {});
});

test('names that collide with Object.prototype are ordinary names', async () => {
  const r = repo();
  const c = r.commit('1').hash;
  await r.flush();
  await r.up({ name: 'constructor', new: c });
  await r.up({ name: 'toString', new: c });
  assert.equal((await r.refs()).lanes.constructor, c);
  assert.ok(validRefName('feature/x.y_z-1') && !validRefName('a..b'));
});

test('race: two updates from the same old, exactly one wins', async () => {
  const r = repo();
  const base = r.commit('base').hash, a = r.commit('A', [base]).hash, b = r.commit('B', [base]).hash;
  await r.flush();
  await r.up({ new: base });
  // Force both callers to read the ref before either writes.
  let reads = 0, release;
  const bothRead = new Promise((res) => { release = res; });
  const kv = {
    ...r.kv,
    get: async (k) => { const v = await r.kv.get(k); if (k === `refs:${R}` && ++reads === 2) release(); await new Promise(setImmediate); return v; },
    getMany: async (ks) => { const v = await r.kv.getMany(ks); if (ks.includes(`refs:${R}`) && ++reads === 2) release(); await new Promise(setImmediate); return v; },
    put: async (k, v, o) => { if (k === `refs:${R}`) await bothRead; return r.kv.put(k, v, o); },
  };
  const res = await Promise.allSettled([a, b].map((n) => r.up({ kv, old: base, new: n })));
  const won = res.findIndex((x) => x.status === 'fulfilled');
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
  const lost = res[1 - won];
  assert.equal(lost.status, 'rejected');
  assert.equal(lost.reason.status, 409);
  assert.equal((await r.refs()).lanes.main, [a, b][won]);
});

test('malformed commit and tree JSON give 400, never a crash', async () => {
  const r = repo();
  const notJson = r.add('this is not json');
  const badTree = r.add({ tree: 5, parents: [] });
  const badParents = r.add({ tree: sha('x'), parents: 'abc' });
  const arr = r.add([1, 2]);
  const t = r.add({ d: [{ n: 'x', h: 'nothex' }] });
  const badTreeRef = r.add({ tree: t, parents: [] });
  const t2 = r.add({ f: [{ n: 'x', m: 'big', s: 1 }] });
  const badFile = r.add({ tree: t2 });
  const manyParents = r.add({ tree: t, parents: Array(1001).fill(sha('p')) });
  await r.flush();
  for (const n of [notJson, badTree, badParents, arr, badTreeRef, badFile, manyParents]) {
    await assert.rejects(r.up({ new: n }), status(400));
  }
  assert.throws(() => parseCommit(Buffer.from([0xff, 0xfe])), status(400));
  assert.deepEqual(parseTree(enc({})), { d: [], f: [] });
  assert.deepEqual(parseCommit(enc({ tree: sha('t') })).parents, []);
});

// Objects that do not hash to their name (impossible in real storage) let us build parent cycles and huge histories.
function fakeObjects(lookup) {
  const rd = {
    async get(hs) { return hs.map((h) => { const d = lookup(h); if (!d) throw new NotFound(h); return { hash: h, data: enc(d) }; }); },
    async missing(hs) { return hs.filter((h) => !lookup(h)); },
  };
  return { reader: () => rd };
}
const H = (i) => i.toString(16).padStart(64, '0');
const T = 'f'.repeat(64);

test('cycle in parents terminates (closure walk and fast-forward check)', async () => {
  const kv = memoryKV();
  const db = { [H(1)]: { tree: T, parents: [H(2)] }, [H(2)]: { tree: T, parents: [H(1)] }, [H(3)]: { tree: T }, [T]: {} };
  const objects = fakeObjects((h) => db[h]);
  const base = { kv, objects, repoId: R, kind: 'lanes', name: 'main', force: false, level: 'write', archived: false };
  await updateRef({ ...base, old: ZERO, new: H(1) });
  await updateRef({ ...base, name: 'other', old: ZERO, new: H(3) });
  await assert.rejects(updateRef({ ...base, name: 'other', old: H(3), new: H(2) }), status(409, /fast-forward/));
  assert.equal((await ancestors(objects, R, H(1))).size, 2);
});

test('history beyond the walk cap is refused as too large', async () => {
  const kv = memoryKV();
  const objects = fakeObjects((h) => (h === T ? {} : { tree: T, parents: [H(parseInt(h, 16) + 1)] }));
  await assert.rejects(
    updateRef({ kv, objects, repoId: R, kind: 'lanes', name: 'main', old: ZERO, new: H(1), force: false, level: 'write', archived: false }),
    status(400, /too large to verify/));
  await assert.rejects(ancestors(objects, R, H(1)), status(400, /too large/));
});

test('tree objects beyond the cap are refused as too large', async () => {
  const kv = memoryKV();
  const objects = fakeObjects((h) => (h === H(1) ? { tree: T } : h === T ? { f: Array.from({ length: 201 }, (_, i) => ({ n: 'f' + i, c: Array.from({ length: 1000 }, (_, j) => H(10 + i * 1000 + j)) })) } : null));
  await assert.rejects(
    updateRef({ kv, objects, repoId: R, kind: 'lanes', name: 'main', old: ZERO, new: H(1), force: false, level: 'write', archived: false }),
    status(400, /too large to verify/));
});

test('verified commits are recorded and later walks stop there; KV cost of an update', async (t) => {
  const r = repo();
  const c1 = r.commit('1').hash;
  await r.flush();
  await r.up({ new: c1 });
  assert.deepEqual((await r.kv.get(`vc:${R}`)).value.c, [c1]);
  await r.up({ old: c1, new: ZERO });
  // c2's parent c1 has no ref any more; its objects being gone from the walk proves the stop:
  const c2 = r.add({ tree: r.add({}), parents: [c1] });
  await r.flush();
  // Every KV command counts, including the object store's shard reads; a getMany is ONE command.
  const n = { get: 0, getMany: 0, put: 0 };
  const kv = { ...r.kv, get: (k) => (n.get++, r.kv.get(k)), getMany: (ks) => (n.getMany++, r.kv.getMany(ks)), put: (k, v, o) => (n.put++, r.kv.put(k, v, o)) };
  const store = createObjectStore({ kv, blobs: r.blobs });
  let gets = 0;
  const objects = { reader: (id, o) => { const rd = store.reader(id, o); return { ...rd, get: (hs) => { gets += hs.length; return rd.get(hs); } }; } };
  await r.up({ kv, objects, name: 'two', new: c2 });
  assert.equal(gets, 3); // target check + c2 in the walk + its tree; c1 and its trees are not read
  assert.deepEqual(n, { get: 0, getMany: 2, put: 2 });
  t.diagnostic(`updateRef kv commands (all docs incl. index shards): ${n.get + n.getMany} reads + ${n.put} writes`);
});

test('INVARIANT: a ref written into KV without updateRef is not a stop point for the closure walk', async () => {
  const r = repo();
  const c1 = r.commit('1', [], { skipDeep: true }); // c1's history is incomplete
  const c2 = r.add({ tree: r.add({}), parents: [c1.hash] });
  await r.flush();
  await r.kv.put(`refs:${R}`, { lanes: { main: c1.hash }, marks: {}, default: 'main' }); // hand-written, never verified
  await assert.rejects(r.up({ old: c1.hash, new: c2 }), status(400, /incomplete upload/));
  assert.equal((await r.refs()).lanes.main, c1.hash);
  // Only the verified-tips list is trusted: once c1 is listed there, the walk stops at it.
  await r.kv.put(`vc:${R}`, { c: [c1.hash] });
  await r.up({ old: c1.hash, new: c2 });
  assert.deepEqual((await r.kv.get(`vc:${R}`)).value.c, [c1.hash, c2]);
});

test('updateRef works without getMany (plain-get fallback)', async () => {
  const r = repo();
  const c1 = r.commit('1').hash, c2 = r.commit('2', [c1]).hash;
  await r.flush();
  const { getMany, ...plain } = r.kv;
  const objects = createObjectStore({ kv: plain, blobs: r.blobs });
  await r.up({ kv: plain, objects, new: c1 });
  await r.up({ kv: plain, objects, old: c1, new: c2 });
  assert.equal((await r.refs()).lanes.main, c2);
  const c3 = r.commit('3', [c2], { skipDeep: true }).hash;
  await r.flush();
  await assert.rejects(r.up({ kv: plain, objects, old: c2, new: c3 }), status(400, /incomplete/));
});

// Regression (review I1): a hash listed as a chunk in one folder and as a folder in another must still be walked.
test('closure: a folder first met as a chunk is still walked (both orders)', async () => {
  for (const aFirst of [true, false]) {
    const r = repo();
    const Y = sha(enc('missing chunk')); // never uploaded
    const X = r.add({ f: [{ n: 'secret', c: [Y] }] });
    const A = r.add({ f: [{ n: 'f', c: [X] }] }); // X as a chunk
    const B = r.add({ d: [{ n: 'sub', h: X }] }); // X as a folder
    const root = r.add({ d: (aFirst ? [A, B] : [B, A]).map((h, i) => ({ n: 'd' + i, h })) });
    const c = r.add({ tree: root });
    await r.flush();
    await assert.rejects(r.up({ kind: 'marks', name: 'm', new: c }), status(400, /incomplete upload/), `aFirst=${aFirst}`);
  }
});

// Regression (review I2): JS must never read a moment or folder differently from Go's case-insensitive decoder.
test('strict parsing: case variants, unknown keys, BOM, non-integer numbers, out-of-range values are refused', () => {
  const A = 'a'.repeat(64), B = 'b'.repeat(64);
  const e = (s) => new TextEncoder().encode(s);
  const badCommits = [
    `{"tree":"${A}","Tree":"${B}"}`, `{"tree":"${A}","Parents":["${B}"]}`, `{"TREE":"${A}"}`, `{"tree":"${A}","extra":1}`,
    `{"tree":"${A}","time":1.0}`, `{"tree":"${A}","time":1e3}`, `{"tree":"${A}","time":1E3}`, `{"tree":"${A}","time":9007199254740993}`,
    `{"tree":"${A.toUpperCase()}"}`, `{"tree":"${A}","author":null}`, `{"tree":"${A}","parents":null}`, `{"tree":"${A}","__proto__":{}}`,
    `﻿{"tree":"${A}"}`,
  ];
  for (const s of badCommits) assert.throws(() => parseCommit(e(s)), status(400), s);
  const badTrees = [
    `{"d":[],"D":[{"n":"x","h":"${B}"}]}`, `{"f":[{"n":"a","m":-1}]}`, `{"f":[{"n":"a","m":1.0}]}`, `{"f":[{"n":"a","m":4294967296}]}`,
    `{"f":[{"n":"a","s":1.5}]}`, `{"f":[{"n":"a","C":["${B}"]}]}`, `{"f":[{"N":"a"}]}`, `{"d":[{"n":"x","h":"${B}","H":"${A}"}]}`,
    '﻿{}', '{"x":[]}', `{"f":[{"n":"a","m":-0}]}`,
  ];
  for (const s of badTrees) assert.throws(() => parseTree(e(s)), status(400), s);
  assert.deepEqual(parseTree(e(`{"f":[{"n":"a","m":4294967295,"s":4294967296,"c":["${B}"]}]}`)).f[0], { n: 'a', m: 4294967295, s: 4294967296, c: [B] });
  assert.deepEqual(parseCommit(e(`{"tree":"${A}","parents":["${B}"],"author":"x","email":"","time":-5,"msg":"m"}`)).time, -5);
});

// Regression (review I4): a tip whose parents are spread over many packs must not force unbounded downloads.
test('closure walk refuses to download more than MAX_PACKS packs', async () => {
  const r = repo();
  let blobGets = 0;
  const blobs = { ...r.blobs, get: (k) => (blobGets++, r.blobs.get(k)) };
  const objects = createObjectStore({ kv: r.kv, blobs });
  const tree = r.add({});
  await r.flush();
  const parents = [];
  for (let k = 0; k < MAX_PACKS + 4; k++) {
    for (let i = 0; i < 5; i++) parents.push(r.add({ tree, author: `r${k}-${i}` }));
    await r.flush();
  }
  const tip = r.add({ tree, parents });
  await r.flush();
  await assert.rejects(r.up({ objects, new: tip }), status(400, /too large to verify/));
  assert.ok(blobGets <= MAX_PACKS, `downloaded ${blobGets} packs`);
});

// Regression (review N1): Go merges a repeated key into what it already decoded; JS keeps only the last copy.
// Any duplicate key, at any depth, is refused before parsing.
test('strict parsing: duplicate keys anywhere are refused, also when spelled with escapes', () => {
  const A = 'a'.repeat(64), B = 'b'.repeat(64);
  const e = (s) => new TextEncoder().encode(s);
  const BS = String.fromCharCode(92); // a backslash, spelled so no escaping layer can eat it
  const badTrees = [
    `{"f":[{"n":"a","m":420,"s":5,"c":["${A}"]}],"f":[{"n":"a"}]}`, // the N1 payload
    `{"d":[],"d":[{"n":"x","h":"${B}"}]}`,
    `{"f":[{"n":"a","c":["${A}"],"c":[]}]}`, // inside an array element
    `{"f":[{"n":"a"},{"n":"b","n":"c"}]}`,
    `{"f":[],"${BS}u0066":[]}`, // "f" written as a unicode escape decodes to the same name
    `{"d":[{"n":"x","${BS}u0068":"${A}","h":"${B}"}]}`,
  ];
  for (const s of badTrees) assert.throws(() => parseTree(e(s)), status(400), s);
  const badCommits = [
    `{"tree":"${A}","tree":"${B}"}`,
    `{"tree":"${A}","parents":["${B}"],"parents":[]}`,
    `{"tree":"${A}","msg":"x","m${BS}u0073g":"y"}`,
  ];
  for (const s of badCommits) assert.throws(() => parseCommit(e(s)), status(400), s);
  // Escapes in ordinary values are fine.
  assert.equal(parseCommit(e(`{"tree":"${A}","msg":"${BS}u0066${BS}n${BS}"q${BS}""}`)).msg, `f${String.fromCharCode(10)}"q"`);
});

test('checkJson: structure, numbers, depth; deep input does not overflow the stack', () => {
  const BS = String.fromCharCode(92);
  for (const ok of ['{}', '[]', ' [ 1 , -2 , 0 ] ', '{"a":[{"b":"x"}],"c":null,"d":true,"e":false}', '"s"', '0', '{"a":{"x":1},"b":{"x":1}}']) {
    assert.equal(checkJson(ok), true, ok);
  }
  for (const no of ['', ' ', '{"f":1,"f":2}', '{"a":{"x":1,"x":1}}', '[{"x":1,"x":2}]', '1.0', '1e3', '-0.5', '01', '-', '{', '}', '[1,]',
    '{"a":1,}', '{,}', '{"a" 1}', '{"a":1 "b":2}', `"${BS}x"`, `"a${String.fromCharCode(10)}b"`, `"${BS}u12"`, '"unterminated', 'tru', 'nul', '{} x', String.fromCharCode(0xfeff) + '{}', '[1]]', "{'a':1}", '{"a":NaN}']) {
    assert.equal(checkJson(no), false, JSON.stringify(no));
  }
  assert.equal(checkJson('['.repeat(32) + ']'.repeat(32)), true);
  assert.equal(checkJson('['.repeat(33) + ']'.repeat(33)), false);
  assert.equal(checkJson('['.repeat(1e6)), false);
  assert.equal(checkJson('{"a":'.repeat(1e5)), false);
  assert.throws(() => parseTree(new TextEncoder().encode('{"d":' + '['.repeat(1e6))), status(400));
});

test('real Go-written moments and folders still parse', () => {
  const dir = new URL('./fixtures/goobj/', import.meta.url);
  const names = readdirSync(dir);
  assert.ok(names.length >= 10);
  for (const n of names) {
    const b = readFileSync(new URL(n, dir));
    assert.equal(sha(b), n.slice(2), n);
    if (n.startsWith('c_')) assert.ok(isHexStr(parseCommit(b).tree), n);
    else parseTree(b);
  }
});
const isHexStr = (h) => /^[0-9a-f]{64}$/.test(h);
