// Writing history on the server: file chunks, trees, moments, and the moves of lanes. The same formats the Go client
// produces (internal/repo/tree.go, internal/store/chunk.go), so anything made here can be pulled with `pry pull`.
import { createHash } from 'node:crypto';
import { HttpError } from './errors.js';
import { writeObjs } from './wire.js';
import { NotFound } from './objects.js';
import { updateRef, ZERO, MAX_COMMITS } from './refs.js';
import { loadMeta } from './api/sync.js';

export { ZERO };
const sha = (b) => createHash('sha256').update(b).digest('hex');

// ---- chunking (content-defined, like the Go store, so the same file makes the same chunks) ----
const MIN_CHUNK = 16 << 10, MAX_CHUNK = 256 << 10, CUT_MASK = 0xffff;
const GEAR16 = (() => { // the low 16 bits of the 64-bit gear table are all the cut test ever looks at
  const M = (1n << 64n) - 1n;
  let x = 0x9E3779B97F4A7C15n;
  const out = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    x = (x + 0x9E3779B97F4A7C15n) & M;
    let z = x;
    z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & M;
    z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & M;
    out[i] = Number((z ^ (z >> 31n)) & 0xffffn);
  }
  return out;
})();

export function chunkBytes(b) {
  const out = [];
  let pos = 0;
  while (pos < b.length) {
    const rest = b.length - pos;
    let n = rest;
    if (rest > MIN_CHUNK) {
      const lim = Math.min(rest, MAX_CHUNK);
      let h = 0;
      n = lim;
      for (let i = MIN_CHUNK; i < lim; i++) {
        h = ((h << 1) + GEAR16[b[pos + i]]) & 0xffff;
        if ((h & CUT_MASK) === 0) { n = i + 1; break; }
      }
    }
    out.push(b.subarray(pos, pos + n));
    pos += n;
  }
  return out;
}

// ---- a batch of new objects, stored together ----
export function createWriter(c, target) {
  const pending = new Map(); // hash -> Buffer
  const add = (buf) => { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); const h = sha(b); pending.set(h, b); return h; };

  return {
    add,
    // data -> {m, s, c:[chunk hashes]} (empty files have no chunks)
    entry(data, mode = 0o644) {
      const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
      return { m: mode, s: b.length, c: chunkBytes(b).map((ch) => add(Buffer.from(ch))) };
    },
    // flat Map path -> entry  ->  root tree hash
    tree(flat) {
      const root = { d: new Map(), f: new Map() };
      for (const [p, e] of flat) {
        const parts = p.split('/');
        let n = root;
        for (const d of parts.slice(0, -1)) { if (!n.d.has(d)) n.d.set(d, { d: new Map(), f: new Map() }); n = n.d.get(d); }
        n.f.set(parts.at(-1), e);
      }
      const write = (n) => {
        const t = {};
        const dirs = [...n.d.keys()].sort();
        if (dirs.length) t.d = dirs.map((k) => ({ n: k, h: write(n.d.get(k)) }));
        const files = [...n.f.keys()].sort();
        if (files.length) t.f = files.map((k) => { const e = n.f.get(k); return { n: k, m: e.m, s: e.s, ...(e.c.length ? { c: e.c } : {}) }; });
        return add(JSON.stringify(t));
      };
      return write(root);
    },
    commit({ tree, parents = [], author, email, time, msg }) {
      return add(JSON.stringify({ tree, ...(parents.length ? { parents } : {}), author, ...(email ? { email } : {}), time, msg }));
    },
    size: () => pending.size,
    // Writes everything in a few requests of at most ~3 MiB each (one blob write each), charged to the project's owner.
    async flush() {
      const all = [...pending.entries()].map(([hash, data]) => ({ hash, data }));
      pending.clear();
      let batch = [], bytes = 0;
      const send = async () => {
        if (!batch.length) return;
        const id = target.repoId;
        await c.objects.put(id, writeObjs(batch), {
          charge: async (n) => {
            if ((target.node.bytes || 0) + n > c.config.repoCapBytes) throw new HttpError(413, 'this project has reached its size limit');
            await c.nodes.chargeBytes(null, n, id);
          },
          refund: (n) => c.nodes.refundBytes(null, n, id),
        });
        batch = []; bytes = 0;
      };
      for (const o of all) {
        if (batch.length && bytes + o.data.length > 3 * 2 ** 20) await send();
        batch.push(o); bytes += o.data.length;
      }
      await send();
    },
  };
}

// ---- reading a whole file back ----
export async function readEntry(r, e) {
  const parts = [];
  for (const ch of e.c) parts.push(await r.obj(ch));
  return Buffer.concat(parts);
}

// ---- moving lanes and marks ----
// Callers have already checked what this person may do; the ref itself is still checked (fast-forward, whole history).
export async function moveRef(c, target, { kind = 'lanes', name, old = ZERO, to = ZERO, force = false }) {
  const { doc } = await loadMeta({ kv: c.kv, target });
  await updateRef({ kv: c.kv, objects: c.objects, repoId: target.repoId, kind, name, old, new: to, force, level: 'admin', archived: doc.archived === true });
}

// ---- history ----
// Every moment reachable from tip (tip included), bounded. Missing parents end that branch.
export async function ancestorsOf(r, tip) {
  const seen = new Set([tip]), st = [tip];
  while (st.length) {
    if (seen.size > MAX_COMMITS) throw new HttpError(413, 'too much history to work with here');
    let cm;
    try { cm = await r.commit(st.pop()); } catch (e) { if (e instanceof NotFound) continue; throw e; }
    for (const p of cm.parents) if (!seen.has(p)) { seen.add(p); st.push(p); }
  }
  return seen;
}

export async function allAncestors(r) {
  const all = new Set();
  for (const tip of [...Object.values(r.refs.lanes), ...Object.values(r.refs.marks)]) {
    if (!all.has(tip)) for (const h of await ancestorsOf(r, tip)) all.add(h);
  }
  return all;
}

export const countMissing = (from, inSet) => { let n = 0; for (const h of from) if (!inSet.has(h)) n++; return n; };

// nearest common ancestor: walk back from b until a moment that a also has
export async function mergeBase(r, a, b) {
  const anc = await ancestorsOf(r, a);
  const seen = new Set([b]), q = [b];
  for (let i = 0; i < q.length && i < 20000; i++) {
    if (anc.has(q[i])) return q[i];
    for (const p of (await r.commit(q[i])).parents) if (!seen.has(p)) { seen.add(p); q.push(p); }
  }
  return null;
}
