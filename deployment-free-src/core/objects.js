// ObjectStore over Blobs + KV.
// Layout: each accepted put body is stored verbatim as blob r/<repoId>/<sha256(body)>.pack (one blob write, immutable).
// Pack list: packs:<repoId> = {packs:[{id, size}]} (what usage() and quota count; written right after the blob).
// Index: 16 shard docs ix:<repoId>:<c> (c = first hex char of the object hash) = {p:[packId...], h:{hash: i}} where
// i indexes the shard's own p list.
import { createHash } from 'node:crypto';
import { ConflictError, kvGetMany } from './kv.js';
import { HttpError } from './errors.js';
import { readObjs, WireError, HEX_RE, MAX_HASHES } from './wire.js';

export class HashMismatch extends WireError {
  constructor(hash) { super(`object ${hash.slice(0, 8)} failed its integrity check`); this.name = 'HashMismatch'; }
}
export class NotFound extends HttpError {
  constructor(hash) { super(404, `object ${hash.slice(0, 8)} not found`); this.name = 'NotFound'; this.hash = hash; }
}
// A reader went past its per-request pack budget. get() reports it as is; updateRef turns it into "too large".
export class TooMuch extends HttpError {
  constructor() { super(413, 'ask for fewer objects at a time'); this.name = 'TooMuch'; }
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
const own = (o, k) => Object.hasOwn(o, k);
const RETRIES = 8;
const MAX_TOTAL = 32 * 2 ** 20; // decompressed size cap per pack (wire bodies are <= 4 MiB)
export const MAX_PACKS = 32; // distinct packs one reader (one request) may download; MAX_DECODED below still bounds memory (8 was too few once a project had been pushed many times)
export const MAX_DECODED = 64 * 2 ** 20; // decoded bytes one reader may hold; packs stay cached, so this bounds residency
const ALL = [...'0123456789abcdef'];
const REPO_RE = /^[0-9a-f]{16,64}$/;

export function checkRepoId(id) {
  if (typeof id !== 'string' || !REPO_RE.test(id)) throw new Error('bad repo id');
  return id;
}

function checkHashes(hexes, max = MAX_HASHES) {
  if (!Array.isArray(hexes) || hexes.length > max) throw new WireError('too many hashes');
  for (const h of hexes) if (typeof h !== 'string' || !HEX_RE.test(h)) throw new WireError('bad hash');
  return hexes;
}

function validShard(v) {
  // Defensive: a shard we cannot understand is treated as storage corruption, never as "empty".
  if (!v || !Array.isArray(v.p) || typeof v.h !== 'object' || v.h === null) throw new Error('corrupt index shard');
  return v;
}

export function createObjectStore({ kv, blobs }) {
  const shardKey = (repoId, c) => `ix:${repoId}:${c}`;
  const packKey = (repoId, id) => `r/${repoId}/${id}.pack`;

  // One reader per request (or per updateRef): caches shard docs and decoded packs only for its own lifetime,
  // within MAX_PACKS downloads and MAX_DECODED decoded bytes. {all:true} fetches all 16 shards on first need.
  function reader(repoId, { all = false } = {}) {
    checkRepoId(repoId);
    const shards = new Map(); // c -> Promise<{value, version} | null>
    const packs = new Map(); // packId -> Map(hash -> data)
    let decoded = 0;
    // Loads the not-yet-cached shards for chars plus `extra` keys in one command; resolves to the extra docs.
    function loadShards(chars, extra = []) {
      const need = [...new Set(all ? ALL : chars)].filter((c) => !shards.has(c));
      const p = kvGetMany(kv, [...need.map((c) => shardKey(repoId, c)), ...extra]);
      need.forEach((c, i) => {
        const sp = p.then((r) => (r[i] ? { value: validShard(r[i].value), version: r[i].version } : null));
        sp.catch(() => {}); // a shard nobody awaits must not become an unhandled rejection
        shards.set(c, sp);
      });
      return p.then((r) => r.slice(need.length));
    }
    const shard = (c) => { if (!shards.has(c)) loadShards([c]); return shards.get(c); };
    async function packOf(h) {
      const d = await shard(h[0]);
      if (!d || !own(d.value.h, h)) return null;
      const id = d.value.p[d.value.h[h]];
      if (typeof id !== 'string' || !HEX_RE.test(id)) throw new Error('corrupt index shard');
      return id;
    }
    async function missing(hexes) {
      await loadShards(hexes.map((h) => h[0]));
      const out = [];
      for (const h of hexes) if (!(await packOf(h))) out.push(h);
      return out;
    }
    async function load(id) {
      if (packs.has(id)) return packs.get(id);
      if (packs.size >= MAX_PACKS || decoded >= MAX_DECODED) throw new TooMuch();
      const body = await blobs.get(packKey(repoId, id));
      if (!body) throw new Error('pack is missing from storage');
      const room = MAX_DECODED - decoded;
      let objs;
      try { objs = readObjs(body, { maxTotal: Math.min(MAX_TOTAL, room) }); } // never decode past the budget
      catch (e) { if (e instanceof WireError && room < MAX_TOTAL) throw new TooMuch(); throw new Error('stored pack is damaged'); }
      const m = new Map();
      for (const o of objs) { m.set(o.hash, o.data); decoded += 36 + o.data.length; }
      packs.set(id, m);
      return m;
    }
    async function get(hexes) {
      await loadShards(hexes.map((h) => h[0]));
      const ids = [];
      for (const h of hexes) { const id = await packOf(h); if (!id) throw new NotFound(h); ids.push(id); }
      const fresh = new Set(ids.filter((id) => !packs.has(id)));
      if (packs.size + fresh.size > MAX_PACKS) throw new TooMuch(); // refuse before downloading anything
      for (const id of fresh) await load(id); // each pack downloaded once per reader
      return hexes.map((h, i) => {
        const data = packs.get(ids[i]).get(h);
        // Never trust the index for content: re-hash before returning.
        if (!data || sha(data) !== h) throw new Error(`stored object ${h.slice(0, 8)} is damaged`);
        return { hash: h, data };
      });
    }
    return { shard, loadShards, missing, get, has: async (h) => !!(await packOf(h)) };
  }

  async function casUpdate(key, first, change) {
    let cur = first;
    for (let i = 0; i < RETRIES; i++) {
      if (i > 0) cur = await kv.get(key);
      const next = change(cur ? cur.value : null);
      if (next === null) return;
      try { await kv.put(key, next, { ifVersion: cur ? cur.version : null }); return true; }
      catch (e) { if (!(e instanceof ConflictError)) throw e; }
    }
    throw new HttpError(503, 'storage busy; retry');
  }

  return {
    // Removes everything stored for a repo (called when its trash entry is purged). Best effort per piece: a piece
    // that fails stays behind and costs space, never exposes anything.
    async deleteRepo(repoId) {
      checkRepoId(repoId);
      const d = await kv.get(`packs:${repoId}`);
      for (const p of d?.value?.packs ?? []) await blobs.delete(packKey(repoId, p.id));
      for (const c of '0123456789abcdef') await kv.delete(shardKey(repoId, c));
      for (const k of ['packs', 'refs', 'vc', 'meta']) await kv.delete(`${k}:${repoId}`);
    },
    reader,
    // A new project that starts as a copy of another's uploads: the same packs and index, nothing decoded or re-encoded.
    // charge(total bytes) runs first (quota); the pack list is written before the blobs so a half copy can still be cleaned up.
    async copyRepo(srcId, dstId, { charge = async () => {} } = {}) {
      checkRepoId(srcId); checkRepoId(dstId);
      const packs = (await kv.get(`packs:${srcId}`))?.value?.packs ?? [];
      if (packs.length > 300) throw new HttpError(413, 'this project has too many separate uploads to copy here; clone it with pry and push your own');
      const total = packs.reduce((s, p) => s + p.size, 0);
      if (!total) return 0;
      await charge(total);
      await kv.put(`packs:${dstId}`, { packs });
      for (const p of packs) {
        const body = await blobs.get(packKey(srcId, p.id));
        if (!body) throw new Error('pack is missing from storage');
        await blobs.put(packKey(dstId, p.id), body);
      }
      for (const c of ALL) { const s = await kv.get(shardKey(srcId, c)); if (s) await kv.put(shardKey(dstId, c), validShard(s.value)); }
      return total;
    },
    async missing(repoId, hexes) { return reader(repoId).missing(checkHashes(hexes)); },
    async has(repoId, hex) { return reader(repoId).has(checkHashes([hex])[0]); },
    async get(repoId, hexes) { return reader(repoId).get(checkHashes(hexes)); },
    async usage(repoId) {
      const d = await kv.get(`packs:${checkRepoId(repoId)}`);
      return d ? d.value.packs.reduce((s, p) => s + p.size, 0) : 0;
    },

    // Quota is the stored blob size: charge(body.length) runs after every hash is verified and before the blob write
    // (R7), so the sum of charges equals usage(). refund only when nothing got indexed.
    async put(repoId, body, { charge = async () => {}, refund = async () => {} } = {}) {
      const r = reader(repoId);
      const objs = readObjs(body, { maxTotal: MAX_TOTAL });
      const hashes = new Set();
      for (const o of objs) {
        if (hashes.has(o.hash)) throw new WireError('duplicate object in upload');
        if (sha(o.data) !== o.hash) throw new HashMismatch(o.hash);
        hashes.add(o.hash);
      }
      const listKey = `packs:${repoId}`;
      const [list] = await r.loadShards([...hashes].map((h) => h[0]), [listKey]);
      const fresh = await r.missing([...hashes]);
      if (!fresh.length) return { stored: 0, bytes: 0 };
      const packId = sha(body);
      // A pack already listed was paid for by the put that stored it (that put then failed half way through indexing).
      const bytes = list?.value?.packs?.some((p) => p.id === packId) ? 0 : body.length;
      if (bytes) await charge(bytes);
      let stage = 'blob', added = false;
      try {
        await blobs.put(packKey(repoId, packId), body);
        stage = 'list';
        added = !!(await casUpdate(listKey, list, (v) => {
          const l = v ?? { packs: [] };
          if (l.packs.some((p) => p.id === packId)) return null;
          l.packs.push({ id: packId, size: body.length });
          return l;
        }));
        stage = 'index'; // from here the pack is counted, so a failure keeps the charge
        // A concurrent identical put listed it first and paid: give our charge back.
        if (bytes && !added) await refund(bytes);
        const byShard = new Map();
        for (const h of fresh) (byShard.get(h[0]) ?? byShard.set(h[0], []).get(h[0])).push(h);
        for (const [c, hs] of byShard) {
          await casUpdate(shardKey(repoId, c), await r.shard(c), (v) => {
            const s = v ? validShard(v) : { p: [], h: {} };
            const add = hs.filter((h) => !own(s.h, h));
            if (!add.length) return null;
            let i = s.p.indexOf(packId);
            if (i < 0) i = s.p.push(packId) - 1;
            for (const h of add) s.h[h] = i;
            return s;
          });
        }
      } catch (e) {
        // Nothing indexed: give the charge back. An unlisted blob is not deleted: a concurrent identical put may own it.
        // shortcut: such a blob is unreadable leaked storage until the same body is uploaded again; add GC if it matters.
        if (stage !== 'index' && bytes) await refund(bytes);
        throw e;
      }
      return { stored: fresh.length, bytes };
    },
  };
}
