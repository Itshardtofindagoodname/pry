// Read endpoints for the web app: info, tree, file, log, moment. JSON shapes match hInfo/hTree/hFile/hLog/hMoment in
// internal/hub/browse.go. The router has already gated c.target at 'read'. Objects are untrusted input: every commit
// and tree goes through parseCommit/parseTree, and every walk is bounded.
import { HttpError } from '../errors.js';
import { getRefs, parseCommit, parseTree } from '../refs.js';
import { HEX_RE } from '../wire.js';
import { NotFound, TooMuch } from '../objects.js';
import { loadMeta, metaView } from './sync.js';
import { forkLink } from './forks.js';
import { aboutAt, detectAbout, readEntry } from '../about.js';

export const MAX_FILE = 25 * 2 ** 20;
const MAX_TREES = 2000, MAX_FILES = 50000, MAX_WALK = 5000, MAX_PATH_WALK = 1000, MAX_SKIP = 10000;
const DIFF_MAX = 2 * 2 ** 20, DIFF_BUDGET = 32 * 2 ** 20, MAX_CHANGES = 300;
const own = (o, k) => Object.hasOwn(o, k);
const README = ['README.md', 'readme.md', 'Readme.md', 'README.markdown', 'README.txt', 'README', 'readme.txt'];
const INLINE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.pdf': 'application/pdf', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
const FILE_CSP = "default-src 'none'; img-src data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

// Same rule as cleanPath in browse.go.
export function cleanPath(p) {
  p = String(p ?? '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (p.length > 512 || p.includes('\0')) throw new HttpError(400, 'bad path');
  if (p === '') return '';
  for (const s of p.split('/')) if (s === '' || s === '.' || s === '..' || s === '.pry' || s === '.git') throw new HttpError(400, `path "${p}" is not allowed`);
  return p;
}

// Per-request view of the repo: one object reader, cached commits/trees, refs and meta.
export async function open(c) {
  const rd = c.objects.reader(c.target.repoId);
  const [refs, meta] = await Promise.all([getRefs(c.kv, c.target.repoId), loadMeta(c)]);
  const commits = new Map(), trees = new Map();
  // One request may need more packs than a single reader allows (a search or a zip reads every file): start a fresh
  // reader when this one has had its share. Every object is still re-hashed on the way out.
  let cur = rd;
  const obj = async (h) => {
    try { return (await cur.get([h]))[0].data; } catch (e) {
      if (!(e instanceof TooMuch)) throw e;
      cur = c.objects.reader(c.target.repoId);
      return (await cur.get([h]))[0].data;
    }
  };
  const commit = async (h) => { if (!commits.has(h)) commits.set(h, parseCommit(await obj(h))); return commits.get(h); };
  const tree = async (h) => {
    if (!trees.has(h)) { if (trees.size >= MAX_TREES) throw new HttpError(413, 'too large to show here'); trees.set(h, parseTree(await obj(h))); }
    return trees.get(h);
  };
  return { rd, refs, meta: meta.doc, obj, commit, tree, id: c.target.repoId };
}

export function defaultTip(r) {
  const lanes = r.refs.lanes;
  const dl = typeof r.meta.defaultLane === 'string' ? r.meta.defaultLane : 'main';
  for (const n of [dl, 'main']) if (own(lanes, n) && HEX_RE.test(lanes[n])) return lanes[n];
  const names = Object.keys(lanes).filter((n) => HEX_RE.test(lanes[n])).sort();
  return names.length ? lanes[names[0]] : null;
}

// lane, mark or full moment id, with an optional ~N (first parents). Null when it cannot be found.
export async function resolveRef(r, spec) {
  let back = 0;
  const i = spec.lastIndexOf('~');
  if (i >= 0) {
    const n = spec.slice(i + 1);
    if (n !== '' && !/^\d{1,4}$/.test(n)) return null;
    back = n === '' ? 1 : Number(n);
    spec = spec.slice(0, i);
  }
  let h = null;
  if (spec === '' || spec.toUpperCase() === 'HEAD' || spec === '@') h = defaultTip(r);
  else if (HEX_RE.test(spec)) h = (await r.rd.has(spec)) ? spec : null;
  else if (own(r.refs.lanes, spec)) h = r.refs.lanes[spec];
  else if (own(r.refs.marks, spec)) h = r.refs.marks[spec];
  if (!h || !HEX_RE.test(h)) return null;
  for (; back > 0; back--) {
    const p = (await r.commit(h)).parents;
    if (!p.length) throw new HttpError(404, 'history is shorter than that');
    h = p[0];
  }
  return h;
}

export async function at(r, ref) {
  const h = ref ? await resolveRef(r, ref) : defaultTip(r);
  if (!h) throw new HttpError(404, ref ? `can't find "${ref}"` : 'this project is empty - push something with `pry push`');
  try { return { tip: h, cm: await r.commit(h) }; } catch (e) { if (e instanceof NotFound) throw new HttpError(404, `can't find "${ref || h}"`); throw e; }
}

export const refParam = (q) => q.get('ref') ?? q.get('lane') ?? '';

export async function dirHash(r, th, p) {
  let h = th;
  if (p === '') return h;
  for (const part of p.split('/')) {
    const d = (await r.tree(h)).d.find((e) => e.n === part);
    if (!d) return null;
    h = d.h;
  }
  return h;
}

export async function lookup(r, th, p) {
  const i = p.lastIndexOf('/');
  const dh = await dirHash(r, th, i < 0 ? '' : p.slice(0, i));
  if (!dh) return null;
  return (await r.tree(dh)).f.find((e) => e.n === p.slice(i + 1)) ?? null;
}

export async function flatten(r, th) {
  const out = new Map();
  const st = [[th, '']];
  while (st.length) {
    const [h, prefix] = st.pop();
    const t = await r.tree(h);
    for (const f of t.f) { out.set(prefix + f.n, f); if (out.size > MAX_FILES) throw new HttpError(413, 'too large to show here'); }
    for (const d of t.d) st.push([d.h, prefix + d.n + '/']);
  }
  return out;
}

export const toItem = (h, c) => ({ id: h, parents: [...c.parents], author: c.author, time: c.time, msg: c.msg });

// ---- info ----

export async function info(c) {
  const t = c.target;
  const r = await open(c);
  const tip = defaultTip(r);
  const card = {
    name: `${t.node.owner}/${t.node.name}`, meta: metaView(c, r.meta), access: t.level, stored: await c.objects.usage(t.repoId),
    raw: 0, logical: 0, files: 0, moments: 0, // not computed on the free server (would cost a full walk per view)
    lanes: Object.keys(r.refs.lanes).length, empty: Object.keys(r.refs.lanes).length === 0,
  };
  if (tip) { try { const cm = await r.commit(tip); card.last = { id: tip, msg: cm.msg, author: cm.author, time: cm.time }; card.about = await aboutAt(c.objects, t.repoId, tip); } catch (e) { if (!(e instanceof NotFound)) throw e; } }
  const p = c.principal;
  return { card, refs: r.refs, user: p ? { name: p.name, role: p.deployer ? 'deployer' : 'member' } : null, mode: 'org', fork: await forkLink(c, r) };
}

// GET /api/r/:owner/:repo/about - the description and tech tags worked out from the files at this ref.
// The web app offers it as "Detect from project" when editing .pryabout.
export async function about(c) {
  const q = c.url.searchParams;
  const r = await open(c);
  const { cm } = await at(r, refParam(q));
  const flat = await flatten(r, cm.tree);
  const read = async (p) => {
    const e = flat.get(p);
    if (!e) throw new NotFound('no such file');
    return readEntry(r, e);
  };
  return detectAbout([...flat.keys()], read);
}

// ---- tree ----

export async function tree(c) {
  const q = c.url.searchParams;
  const p = cleanPath(q.get('path'));
  const r = await open(c);
  const { tip, cm } = await at(r, refParam(q));
  const dh = await dirHash(r, cm.tree, p);
  if (!dh) throw new HttpError(404, `no folder "${p}"`);
  const t = await r.tree(dh);
  const items = [...t.d.map((d) => ({ name: d.n, dir: true, size: 0 })), ...t.f.map((f) => ({ name: f.n, dir: false, size: f.s, ...(f.m ? { mode: f.m } : {}) }))];
  items.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
  let readme = '';
  if (p === '' && typeof r.meta.readme === 'string' && r.meta.readme) {
    try { if (await lookup(r, cm.tree, cleanPath(r.meta.readme))) readme = cleanPath(r.meta.readme); } catch (e) { if (!(e instanceof HttpError) || e.status !== 400) throw e; }
  }
  if (!readme) for (const n of README) if (t.f.some((f) => f.n === n)) { readme = p ? p + '/' + n : n; break; }
  let docs = [];
  if (p === '') {
    try {
      docs = [...(await flatten(r, cm.tree)).keys()].filter((x) => /\.(md|markdown)$/i.test(x));
      const depth = (x) => x.split('/').length;
      docs.sort((a, b) => depth(a) - depth(b) || (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
      docs = docs.slice(0, 100);
    } catch (e) { if (!(e instanceof HttpError) || e.status !== 413) throw e; docs = []; }
  }
  const last = q.get('last') === '1' ? await lastFor(r, tip, p, items) : null;
  return { commit: tip, path: p, items, readme, docs, ...(last ? { last } : {}) };
}

// For every item in a folder, the newest moment that changed it. A folder counts as changed when anything
// inside changed, so it shows the folder's most recently edited file. Tree hashes make this cheap.
async function childrenOf(r, th, p) {
  const h = await dirHash(r, th, p);
  if (!h) return null;
  const t = await r.tree(h);
  const out = new Map();
  for (const d of t.d) out.set(d.n, 'd' + d.h);
  for (const f of t.f) out.set(f.n, 'f' + JSON.stringify([f.m, f.s, f.c]));
  return out;
}

async function lastFor(r, tip, dir, items) {
  const out = {};
  const need = new Set(items.map((i) => i.name));
  if (!need.size) return out;
  const hist = await history(r, tip, 3000);
  for (const { h, c: cm } of hist) {
    if (!need.size) break;
    const cur = await childrenOf(r, cm.tree, dir);
    if (!cur) continue; // the folder did not exist yet in this older moment
    let prev = new Map();
    if (cm.parents.length) {
      try { prev = (await childrenOf(r, (await r.commit(cm.parents[0])).tree, dir)) ?? new Map(); }
      catch (e) { if (!(e instanceof NotFound)) throw e; }
    }
    for (const name of [...need]) {
      if (cur.get(name) === prev.get(name)) continue; // both missing, or identical content
      out[name] = toItem(h, cm);
      need.delete(name);
    }
  }
  return out;
}

// ---- file ----

export const isBinary = (b) => b.subarray(0, 8000).includes(0);

export async function file(c) {
  const q = c.url.searchParams;
  const p = cleanPath(q.get('path'));
  if (p === '') throw new HttpError(400, 'bad path');
  const r = await open(c);
  const { cm } = await at(r, refParam(q));
  const e = await lookup(r, cm.tree, p);
  if (!e) throw new HttpError(404, `no file "${p}" at that point in history`);
  if (e.s > MAX_FILE || e.s < 0) throw new HttpError(413, 'this file is too large to show here (max 25 MB)');
  const miss = await r.rd.missing(e.c);
  if (miss.length) throw new HttpError(404, 'part of this file is missing on the server');
  const first = e.c.length ? await r.obj(e.c[0]) : new Uint8Array(0);
  const name = p.slice(p.lastIndexOf('/') + 1);
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  const headers = { 'Content-Security-Policy': FILE_CSP, 'X-Pry-Size': String(e.s) };
  const attach = { 'Content-Disposition': `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"` };
  if (q.get('dl') === '1') Object.assign(headers, { 'Content-Type': 'application/octet-stream' }, attach);
  else if (INLINE[ext]) Object.assign(headers, { 'Content-Type': INLINE[ext] }, attach);
  else if (e.s > 0 && isBinary(first)) Object.assign(headers, { 'Content-Type': 'application/octet-stream', 'X-Pry-Binary': '1' }, attach);
  else headers['Content-Type'] = 'text/plain; charset=utf-8'; // never text/html: hosted HTML must not run on this origin

  let i = 0, sent = 0;
  const stream = new ReadableStream({
    async pull(ctl) {
      try {
        if (i >= e.c.length) return ctl.close();
        const b = i === 0 ? first : await r.obj(e.c[i]);
        i++;
        sent += b.length;
        if (sent > MAX_FILE) throw new Error('file larger than its entry says');
        ctl.enqueue(b);
      } catch (err) { ctl.error(err); }
    },
  });
  return new Response(stream, { status: 200, headers });
}

// ---- log ----

// Newest first by time (same order as Repo.History), bounded. A missing parent ends that branch of the walk.
export async function history(r, tip, max) {
  const seen = new Set([tip]);
  const q = [{ h: tip, c: await r.commit(tip) }];
  const out = [];
  while (q.length && out.length < max) {
    let bi = 0;
    for (let i = 1; i < q.length; i++) if (q[i].c.time > q[bi].c.time) bi = i;
    const cur = q.splice(bi, 1)[0];
    out.push(cur);
    for (const p of cur.c.parents) {
      if (seen.has(p)) continue;
      seen.add(p);
      try { q.push({ h: p, c: await r.commit(p) }); } catch (e) { if (!(e instanceof NotFound)) throw e; }
    }
  }
  return out;
}

// What a path points at in a tree (file entry or folder hash), as a comparable string.
async function at_path(r, th, p) {
  const f = await lookup(r, th, p);
  if (f) return 'f' + JSON.stringify([f.m, f.s, f.c]);
  const d = await dirHash(r, th, p);
  return d ? 'd' + d : '';
}

export async function log(c) {
  const q = c.url.searchParams;
  const int = (k) => { const n = Number.parseInt(q.get(k) ?? '', 10); return Number.isFinite(n) ? n : 0; };
  let limit = int('limit') || int('n');
  limit = limit <= 0 ? 50 : Math.min(limit, 200);
  const skip = Math.min(Math.max(int('skip'), 0), MAX_SKIP);
  const p = cleanPath(q.get('path'));
  const r = await open(c);
  const { tip } = await at(r, refParam(q));
  const out = [];
  let walked;
  if (p === '') {
    const hist = await history(r, tip, Math.min(skip + limit, MAX_WALK));
    walked = hist.length;
    for (const { h, c: cm } of hist.slice(skip)) out.push(toItem(h, cm));
  } else {
    const hist = await history(r, tip, MAX_PATH_WALK);
    walked = hist.length;
    let n = 0;
    for (const { h, c: cm } of hist) {
      let changed = true;
      if (cm.parents.length) {
        try { changed = (await at_path(r, cm.tree, p)) !== (await at_path(r, (await r.commit(cm.parents[0])).tree, p)); } catch (e) { if (!(e instanceof NotFound)) throw e; }
      }
      if (changed) { if (n >= skip && out.length < limit) out.push(toItem(h, cm)); n++; }
      if (out.length >= limit) break;
    }
  }
  return { items: out, total: walked }; // total = moments walked (bounded), not the full history length
}

// ---- moment ----

// Myers line diff, port of internal/diff (Lines, Hunks, Count).
const MAX_D = 2500;
function replaceAll(a, b) { return [...a.map((s) => ['-', s]), ...b.map((s) => ['+', s])]; }
function myers(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return replaceAll(a, b);
  const lim = Math.min(n + m, MAX_D), off = lim + 1;
  const v = new Int32Array(2 * lim + 3);
  const trace = [];
  let found = false;
  for (let d = 0; d <= lim && !found; d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  if (!found) return replaceAll(a, b);
  const rev = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vv = trace[d], k = x - y;
    const pk = k === -d || (k !== d && vv[k - 1 + d] < vv[k + 1 + d]) ? k + 1 : k - 1;
    const px = vv[pk + d], py = px - pk;
    while (x > px && y > py) { rev.push(['=', a[x - 1]]); x--; y--; }
    if (x === px) { rev.push(['+', b[y - 1]]); y--; } else { rev.push(['-', a[x - 1]]); x--; }
  }
  while (x > 0 && y > 0) { rev.push(['=', a[x - 1]]); x--; y--; }
  return rev.reverse();
}
export function diffLines(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return [...a.slice(0, p).map((l) => ['=', l]), ...myers(a.slice(p, a.length - s), b.slice(p, b.length - s)), ...a.slice(a.length - s).map((l) => ['=', l])];
}
export const split = (s) => { if (s === '') return []; const l = s.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
export function hunks(ops, ctx) {
  const out = [];
  const n = ops.length;
  let i = 0, oldN = 1, newN = 1;
  while (i < n) {
    if (ops[i][0] === '=') { oldN++; newN++; i++; continue; }
    let start = i;
    for (let k = 0; k < ctx && start > 0 && ops[start - 1][0] === '='; k++) start--;
    const back = i - start;
    const h = { os: oldN - back, ol: 0, ns: newN - back, nl: 0, lines: [] };
    let j = start, eqRun = 0, end = i;
    while (j < n) {
      if (ops[j][0] === '=') { if (++eqRun > 2 * ctx) break; } else { eqRun = 0; end = j; }
      j++;
    }
    const stop = Math.min(end + 1 + ctx, n);
    for (let k = start; k < stop; k++) {
      const [t, s] = ops[k];
      h.lines.push({ t, s });
      if (t !== '+') h.ol++;
      if (t !== '-') h.nl++;
    }
    for (let k = i; k < stop; k++) { if (ops[k][0] !== '+') oldN++; if (ops[k][0] !== '-') newN++; }
    i = stop;
    out.push(h);
  }
  return out;
}

export const sameEntry = (a, b) => a.m === b.m && a.s === b.s && a.c.length === b.c.length && a.c.every((h, i) => h === b.c[i]);
export function diffFlat(old, nu) {
  const out = [];
  for (const [p, e] of nu) { const o = old.get(p); if (!o) out.push([p, 'added']); else if (!sameEntry(o, e)) out.push([p, 'modified']); }
  for (const p of old.keys()) if (!nu.has(p)) out.push([p, 'removed']);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export async function moment(c) {
  const r = await open(c);
  const id = c.params.id;
  const h = await resolveRef(r, id);
  if (!h) throw new HttpError(404, `can't find "${id}" (not a lane, mark or moment id)`);
  let cm;
  try { cm = await r.commit(h); } catch (e) { if (e instanceof NotFound) throw new HttpError(404, `can't find "${id}"`); throw e; }
  const nu = await flatten(r, cm.tree);
  const old = cm.parents.length ? await flatten(r, (await r.commit(cm.parents[0])).tree) : new Map();
  const changes = diffFlat(old, nu);
  const files = await fileDiffs(r, old, nu, changes.slice(0, MAX_CHANGES));
  return { moment: toItem(h, cm), files, changed: changes.length, truncated: changes.length > MAX_CHANGES };
}

// The line-by-line diff of the listed changes between two file lists (as the moment and compare pages show).
export async function fileDiffs(r, old, nu, changes) {
  let budget = DIFF_BUDGET;
  const read = async (e) => {
    const parts = [];
    let n = 0;
    for (const ch of e.c) { const b = await r.obj(ch); n += b.length; if (n > DIFF_MAX || n > budget) return null; parts.push(b); }
    budget -= n;
    return Buffer.concat(parts);
  };
  const files = [];
  for (const [p, kind] of changes) {
    const fd = { path: p, kind, add: 0, del: 0 };
    const o = old.get(p), n = nu.get(p);
    if ((o && o.s > DIFF_MAX) || (n && n.s > DIFF_MAX)) { files.push({ ...fd, tooBig: true }); continue; }
    const a = o ? await read(o) : Buffer.alloc(0);
    const b = n ? await read(n) : Buffer.alloc(0);
    if (!a || !b) { files.push({ ...fd, tooBig: true }); continue; }
    if (isBinary(a) || isBinary(b)) { files.push({ ...fd, binary: true }); continue; }
    const ops = diffLines(split(a.toString('utf8')), split(b.toString('utf8')));
    for (const [t] of ops) { if (t === '+') fd.add++; else if (t === '-') fd.del++; }
    const hs = hunks(ops, 3);
    files.push(hs.length ? { ...fd, hunks: hs } : fd);
  }
  return files;
}
