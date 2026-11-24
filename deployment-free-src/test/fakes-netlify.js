// A stand-in for Netlify Blobs: stores with ETags and the onlyIfNew / onlyIfMatch conditions Netlify checks atomically.
export function fakeNetlify() {
  const stores = new Map();
  const make = () => {
    const m = new Map();
    let n = 0;
    const write = (key, v, o = {}) => {
      if (o.onlyIfNew && m.has(key)) return { modified: false };
      if (o.onlyIfMatch !== undefined && m.get(key)?.etag !== o.onlyIfMatch) return { modified: false };
      const etag = `"${++n}"`;
      m.set(key, { ...v, etag });
      return { modified: true, etag };
    };
    return {
      async getWithMetadata(key, opts) { const c = m.get(key); return c ? { data: opts?.type === 'json' ? JSON.parse(c.text) : c.buf, etag: c.etag, metadata: {} } : null; },
      async get(key) { const c = m.get(key); return c ? c.buf.slice(0) : null; },
      async setJSON(key, value, o) { return write(key, { text: JSON.stringify(value) }, o); },
      async set(key, data, o) { return write(key, { buf: data.slice(0) }, o); },
      async delete(key) { m.delete(key); },
      async list({ prefix = '' } = {}) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, etag: m.get(key).etag })), directories: [] }; },
      raw: m,
    };
  };
  const getStore = ({ name }) => { if (!stores.has(name)) stores.set(name, make()); return stores.get(name); };
  return { getStore, stores };
}
