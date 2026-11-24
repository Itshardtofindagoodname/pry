// Storage on Netlify Blobs, so the whole server needs one service and nothing to install.
//
// netlifyKV(store): small JSON documents with compare-and-swap. `store` is a Netlify Blobs store opened with strong
// consistency (a read always sees the latest write). A document's version is its ETag. Writes use the store's own
// conditions (onlyIfNew / onlyIfMatch), which Netlify checks atomically.
//
// Netlify Blobs has no conditional delete, so deleting a specific version is done as a conditional overwrite with a
// "deleted" marker. A marker reads as absent, may be created again, and is skipped by list(). Markers are tiny and
// stay; plain deletes (no version) remove the document for real.
//
// netlifyBlobs(store): immutable bytes (packs). A write that reports "not modified" is only accepted when the bytes
// already stored are exactly ours; a failed write is never taken for stored.
import { ConflictError } from '../../core/kv.js';
import { limiter, retrying } from '../retry.js';

const gate = limiter(8); // at most 8 storage requests at once from one server instance
// A store whose every call is limited and retried. Conditional writes are handled in put(): a retry after an unknown outcome can
// report "not modified" for a write that did land.
const steady = (store, o) => Object.fromEntries(['getWithMetadata', 'get', 'setJSON', 'set', 'delete', 'list'].map((m) => [m, (...a) => gate(() => retrying(() => store[m](...a), o))]));
const writeAgain = (store, o) => ({ ...steady(store, o), setCond: (key, value, opts) => gate(async () => { let tried = 0; const w = await retrying(() => { tried++; return store.setJSON(key, value, opts); }, o); return { ...w, retried: tried > 1 }; }) });

const MARK = { __pry_deleted: 1 };
const isMark = (v) => v !== null && typeof v === 'object' && v.__pry_deleted === 1;
const badKey = (key) => typeof key !== 'string' || !key || key.length > 500 || key.startsWith('/');

export function netlifyKV(raw, o = {}) {
  const store = writeAgain(raw, o);
  async function read(key) {
    if (badKey(key)) throw new TypeError('bad key');
    const r = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
    if (!r || isMark(r.data)) return null;
    return { value: r.data, version: r.etag };
  }
  const etagOf = async (key, wrote) => wrote.etag || (await read(key))?.version;

  return {
    get: read,
    getMany: (keys) => Promise.all(keys.map(read)),

    async put(key, value, { ifVersion } = {}) {
      if (badKey(key)) throw new TypeError('bad key');
      if (JSON.stringify(value) === undefined) throw new TypeError('value is not JSON');
      if (ifVersion === undefined) return etagOf(key, await store.setJSON(key, value));
      if (ifVersion === null) { // only if absent (a deleted-marker counts as absent)
        const w = await store.setCond(key, value, { onlyIfNew: true });
        if (w.modified) return etagOf(key, w);
        const cur = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
        if (w.retried && cur && JSON.stringify(cur.data) === JSON.stringify(value)) return cur.etag; // our first attempt had landed
        if (cur && isMark(cur.data)) {
          const again = await store.setCond(key, value, { onlyIfMatch: cur.etag });
          if (again.modified) return etagOf(key, again);
        }
        throw new ConflictError();
      }
      const w = await store.setCond(key, value, { onlyIfMatch: ifVersion });
      if (!w.modified) {
        const cur = w.retried ? await store.getWithMetadata(key, { type: 'json', consistency: 'strong' }) : null;
        if (cur && JSON.stringify(cur.data) === JSON.stringify(value)) return cur.etag; // our first attempt had landed
        throw new ConflictError();
      }
      return etagOf(key, w);
    },

    async delete(key, { ifVersion } = {}) {
      if (badKey(key)) throw new TypeError('bad key');
      if (ifVersion === undefined) { await store.delete(key); return; }
      const w = await store.setCond(key, MARK, { onlyIfMatch: String(ifVersion) });
      if (!w.modified && !(w.retried && isMark((await store.getWithMetadata(key, { type: 'json', consistency: 'strong' }))?.data))) throw new ConflictError();
    },

    async list(prefix) {
      const r = await store.list({ prefix });
      const keys = r.blobs.map((b) => b.key).sort();
      const live = await Promise.all(keys.map(async (k) => ((await read(k)) ? k : null)));
      return live.filter(Boolean);
    },

    // Netlify Blobs has no expiry, so old rate-limit counters are removed here (the router calls this about hourly).
    async sweep(now = Date.now()) {
      const day = Math.floor(now / 86_400_000);
      for (const b of (await store.list({ prefix: 'pl:' })).blobs) {
        const d = Number(b.key.split(':').pop());
        if (Number.isFinite(d) && d < day - 1) await store.delete(b.key);
      }
      for (const b of (await store.list({ prefix: 'rl:' })).blobs) {
        const doc = await read(b.key);
        if (!doc || !(now - Number(doc.value?.start ?? 0) < 3_600_000)) await store.delete(b.key);
      }
    },
  };
}

const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

export function netlifyBlobs(raw, o = {}) {
  const store = steady(raw, o);
  const self = {
    async put(key, bytes) {
      if (badKey(key)) throw new TypeError('bad key');
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const w = await store.set(key, buf, { onlyIfNew: true });
      if (w.modified) return;
      const cur = await self.get(key);
      if (!cur || !same(cur, bytes)) throw new Error('could not store the pack');
    },
    async get(key) {
      if (badKey(key)) throw new TypeError('bad key');
      const b = await store.get(key, { type: 'arrayBuffer', consistency: 'strong' });
      return b ? new Uint8Array(b) : null;
    },
    async delete(key) { await store.delete(key); },
  };
  return self;
}
