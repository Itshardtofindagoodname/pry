// Same bytes as WriteObjs/ReadObjs/PackHashes/UnpackHashes in internal/repo/httpremote.go:
// one zstd frame holding repeated [32-byte hash][u32 LE length][data].
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export class WireError extends Error {
  constructor(message) { super(message); this.name = 'WireError'; this.status = 400; }
}

export const MAX_HASHES = 4096;
export const HEX_RE = /^[0-9a-f]{64}$/;

// Node's zstd ignores trailing bytes, ignores a second frame and returns partial output for a cut frame,
// so we walk the frame structure ourselves and require exactly one complete frame covering the whole body.
function frameEnd(b) {
  const need = (n) => { if (n > b.length) throw new WireError('truncated stream'); };
  need(5);
  if (b[0] !== 0x28 || b[1] !== 0xb5 || b[2] !== 0x2f || b[3] !== 0xfd) throw new WireError('not a zstd stream');
  const fhd = b[4];
  if (fhd & 0x08) throw new WireError('bad zstd header');
  const single = (fhd >> 5) & 1, fcsFlag = fhd >> 6;
  let p = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + [single, 2, 4, 8][fcsFlag];
  for (;;) {
    need(p + 3);
    const h = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
    const type = (h >> 1) & 3, size = h >>> 3;
    if (type === 3) throw new WireError('bad zstd block');
    p += 3 + (type === 1 ? 1 : size);
    need(p);
    if (h & 1) break;
  }
  if (fhd & 0x04) p += 4;
  need(p);
  return p;
}

export function readObjs(body, { maxTotal = 64 * 2 ** 20, maxObj = 64 * 2 ** 20 } = {}) {
  if (!(body instanceof Uint8Array)) throw new WireError('bad body');
  if (body.length === 0) return []; // Go's reader treats an empty body as an empty list
  if (frameEnd(body) !== body.length) throw new WireError('trailing data after stream');
  let raw;
  try { raw = zstdDecompressSync(body, { maxOutputLength: maxTotal }); } // the cap bounds the allocation
  catch (e) { throw new WireError(e?.code === 'ERR_BUFFER_TOO_LARGE' ? 'upload too large' : 'bad zstd stream'); }
  const out = [];
  for (let p = 0; p < raw.length;) {
    if (raw.length - p < 36) throw new WireError('truncated object header');
    const n = raw.readUInt32LE(p + 32);
    if (n > maxObj) throw new WireError('oversized object');
    if (raw.length - p - 36 < n) throw new WireError('truncated object');
    out.push({ hash: raw.toString('hex', p, p + 32), data: raw.subarray(p + 36, p + 36 + n) });
    p += 36 + n;
  }
  return out;
}

export function writeObjs(objs) {
  const parts = [];
  for (const o of objs) {
    const h = Buffer.alloc(36);
    Buffer.from(checkHex(o.hash), 'hex').copy(h);
    h.writeUInt32LE(o.data.length, 32);
    parts.push(h, o.data);
  }
  return zstdCompressSync(Buffer.concat(parts));
}

function checkHex(h) {
  if (typeof h !== 'string' || !HEX_RE.test(h)) throw new WireError('bad hash');
  return h;
}

export function packHashes(hexes) {
  if (!Array.isArray(hexes) || hexes.length > MAX_HASHES) throw new WireError('too many hashes');
  return Buffer.concat(hexes.map((h) => Buffer.from(checkHex(h), 'hex')));
}

export function unpackHashes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length % 32 !== 0) throw new WireError('bad hash list');
  if (bytes.length / 32 > MAX_HASHES) throw new WireError('too many hashes');
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const out = [];
  for (let p = 0; p < b.length; p += 32) out.push(b.toString('hex', p, p + 32));
  return out;
}
