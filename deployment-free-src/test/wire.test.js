import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { readObjs, writeObjs, packHashes, unpackHashes, WireError } from '../core/wire.js';

const fx = (n) => new URL('./fixtures/' + n, import.meta.url);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const obj = (s) => { const data = Buffer.from(s); return { hash: sha(data), data }; };
const hdr = (hash, len) => { const b = Buffer.alloc(36); Buffer.from(hash, 'hex').copy(b); b.writeUInt32LE(len, 32); return b; };

test('decodes the stream written by Go WriteObjs', () => {
  const want = JSON.parse(readFileSync(fx('objs.json'), 'utf8'));
  const got = readObjs(readFileSync(fx('objs.zst')));
  assert.equal(got.length, 3);
  got.forEach((o, i) => {
    assert.equal(o.hash, want[i].hash);
    assert.equal(Buffer.from(o.data).toString('hex'), want[i].hex);
    assert.equal(sha(o.data), o.hash);
  });
});

test('round trip, including an empty object and an empty stream', () => {
  const x = [obj('a'), obj(''), obj('x'.repeat(100000))];
  const back = readObjs(writeObjs(x));
  assert.deepEqual(back.map((o) => [o.hash, Buffer.from(o.data).toString()]), x.map((o) => [o.hash, o.data.toString()]));
  assert.deepEqual(readObjs(writeObjs([])), []);
});

test('truncated compressed stream is refused', () => {
  const w = writeObjs([obj('hello world '.repeat(50))]);
  for (let cut = 1; cut < w.length; cut++) assert.throws(() => readObjs(w.subarray(0, cut)), WireError);
});

test('truncated object inside a complete frame is refused', () => {
  const o = obj('abcdef');
  assert.throws(() => readObjs(zstdCompressSync(Buffer.concat([hdr(o.hash, 6), Buffer.from('abc')]))), WireError);
  assert.throws(() => readObjs(zstdCompressSync(hdr(o.hash, 6).subarray(0, 20))), WireError);
});

test('trailing garbage and a second frame are refused', () => {
  const w = writeObjs([obj('a')]);
  assert.throws(() => readObjs(Buffer.concat([w, Buffer.from('xyz')])), WireError);
  assert.throws(() => readObjs(Buffer.concat([w, w])), WireError);
  assert.throws(() => readObjs(Buffer.from('not zstd at all')), WireError);
});

test('a 2 GB length field is refused before allocation', () => {
  const o = obj('a');
  assert.throws(() => readObjs(zstdCompressSync(Buffer.concat([hdr(o.hash, 2 ** 31), Buffer.from('a')]))), /oversized object/);
  assert.throws(() => readObjs(zstdCompressSync(Buffer.concat([hdr(o.hash, 10), Buffer.alloc(10)])), { maxObj: 9 }), /oversized object/);
});

test('zstd bomb past maxTotal is refused without expanding it', () => {
  const bomb = zstdCompressSync(Buffer.alloc(256 * 2 ** 20)); // 256 MiB of zeros, ~8 KB compressed
  assert.ok(bomb.length < 64 * 1024);
  const before = process.memoryUsage().rss;
  assert.throws(() => readObjs(bomb, { maxTotal: 4 * 2 ** 20 }), WireError);
  assert.throws(() => readObjs(bomb), WireError); // default 64 MiB cap
  assert.ok(process.memoryUsage().rss - before < 200 * 2 ** 20);
});

test('packHashes / unpackHashes', () => {
  const hs = [sha('a'), sha('b')];
  const b = packHashes(hs);
  assert.equal(b.length, 64);
  assert.deepEqual(unpackHashes(b), hs);
  assert.deepEqual(unpackHashes(new Uint8Array(0)), []);
  assert.throws(() => unpackHashes(new Uint8Array(33)), WireError);
  assert.throws(() => unpackHashes(new Uint8Array(32 * 4097)), WireError);
  assert.equal(unpackHashes(new Uint8Array(32 * 4096)).length, 4096);
  assert.throws(() => packHashes(['ABC']), WireError);
  assert.throws(() => packHashes([sha('a').toUpperCase()]), WireError);
});
