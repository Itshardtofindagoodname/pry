import { retrying } from '../retry.js';
// Blobs on Vercel Blob in PRIVATE mode: the files can only be read with this project's credentials, never by URL.
// Names are unique per pack (the pack's own hash), so a blob is never overwritten: an "already exists" reply to a
// put means the same bytes are already stored, which is what the core's contract calls a no-op.
export function vercelBlobs(sdk) {
  const { put, get, del } = sdk;
  const self = {
    async put(key, bytes) {
      try {
        await put(key, Buffer.from(bytes), { access: 'private', addRandomSuffix: false, allowOverwrite: false, contentType: 'application/octet-stream' });
      } catch (e) {
        // "already exists" is fine only if the stored bytes really are ours. Whatever the error says, read it back:
        // a failed write must never be reported as stored.
        const cur = await self.get(key).catch(() => null);
        if (!cur || cur.length !== bytes.length || Buffer.compare(cur, bytes) !== 0) throw e;
      }
    },
    async get(key) {
      const r = await retrying(() => get(key, { access: 'private', useCache: false }));
      if (!r) return null;
      if (r.statusCode !== undefined && r.statusCode !== 200) return null;
      return new Uint8Array(await new Response(r.stream).arrayBuffer());
    },
    async delete(key) {
      try { await del(key); } catch (e) { if (!/not.?found/i.test(String(e?.message))) throw e; }
    },
  };
  return self;
}
