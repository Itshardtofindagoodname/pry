// Storage contracts. Core code sees storage only through these two shapes.
//
// KV (small JSON documents with compare-and-swap):
//   get(key)                      -> {value, version} | null
//   put(key, value, {ifVersion})  -> new version. ifVersion undefined = unconditional,
//                                    null = only if absent, string = only if it equals the current version.
//                                    A mismatch throws ConflictError.
//   delete(key, {ifVersion})      -> void (missing key is fine; a given ifVersion must match)
//   list(prefix)                  -> sorted keys starting with prefix
//   getMany(keys)  (OPTIONAL)     -> array of ({value, version} | null), same order as keys. One storage command
//                                    (Redis MGET). Core calls it through kvGetMany(), which falls back to parallel gets.
//
// KV contract: an adapter MUST implement get, put (with ifVersion: undefined | null | version string, atomic
// compare-and-swap), delete (with optional ifVersion) and list. It MAY implement getMany; it should, because
// the object store and refs rely on it to keep a push to a handful of commands.
//
// Blobs (immutable bytes): put(key, bytes), get(key) -> Uint8Array | null, delete(key).
// A put of an existing key with different bytes throws; with the same bytes it is a no-op.

export class ConflictError extends Error {
  constructor(message = 'version conflict') { super(message); this.name = 'ConflictError'; }
}

// Reads many docs in one command when the adapter supports it.
export const kvGetMany = (kv, keys) => (!keys.length ? Promise.resolve([]) : kv.getMany ? kv.getMany(keys) : Promise.all(keys.map((k) => kv.get(k))));

// One request's view of the storage: a document read twice in the same request is fetched once (a request resolves the same
// account, folders and project several times, and every fetch is a network round trip to the storage service). A write
// forgets that document. Callers always get their own copy, so changing one never changes what another reads. Not shared
// between requests, so nothing is ever stale for longer than the request itself.
export function cachedKV(kv) {
  const seen = new Map(); // key -> Promise<{value, version} | null>
  const keep = (k, p) => { p.catch(() => seen.delete(k)); seen.set(k, p); return p; };
  const copy = (d) => (d ? { value: structuredClone(d.value), version: d.version } : d);
  const get = (key) => (seen.has(key) ? seen.get(key) : keep(key, kv.get(key))).then(copy);
  return {
    get,
    async getMany(keys) {
      const miss = [...new Set(keys.filter((k) => !seen.has(k)))];
      if (miss.length) {
        const all = kv.getMany ? kv.getMany(miss) : Promise.all(miss.map((k) => kv.get(k)));
        miss.forEach((k, i) => keep(k, all.then((r) => r[i])));
      }
      return Promise.all(keys.map(get));
    },
    async put(key, value, o) { seen.delete(key); try { return await kv.put(key, value, o); } finally { seen.delete(key); } },
    async delete(key, o) { seen.delete(key); try { return await kv.delete(key, o); } finally { seen.delete(key); } },
    list: (prefix) => kv.list(prefix),
    ...(kv.sweep ? { sweep: () => kv.sweep() } : {}),
  };
}

export function memoryKV() {
  const m = new Map(); // key -> {json, version}
  let counter = 0;
  const check = (key, ifVersion) => {
    if (typeof key !== 'string' || !key) throw new TypeError('bad key');
    if (ifVersion === undefined) return;
    const cur = m.get(key);
    if (ifVersion === null ? cur : !cur || cur.version !== ifVersion) throw new ConflictError();
  };
  const get = (key) => {
    const cur = m.get(key);
    return cur ? { value: JSON.parse(cur.json), version: cur.version } : null;
  };
  return {
    async get(key) { return get(key); },
    async getMany(keys) { return keys.map(get); },
    async put(key, value, { ifVersion } = {}) {
      check(key, ifVersion);
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError('value is not JSON');
      const version = String(++counter);
      m.set(key, { json, version });
      return version;
    },
    async delete(key, { ifVersion } = {}) {
      check(key, ifVersion);
      m.delete(key);
    },
    async list(prefix) {
      return [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
    keys: () => [...m.keys()], // for tests
  };
}

export function memoryBlobs() {
  const m = new Map();
  return {
    async put(key, bytes) {
      const cur = m.get(key);
      if (cur) {
        if (Buffer.compare(cur, bytes) !== 0) throw new Error('blob is immutable');
        return;
      }
      m.set(key, Uint8Array.from(bytes));
    },
    async get(key) {
      const cur = m.get(key);
      return cur ? Uint8Array.from(cur) : null;
    },
    async delete(key) { m.delete(key); },
    keys: () => [...m.keys()], // for tests
  };
}
