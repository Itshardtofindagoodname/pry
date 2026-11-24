// Forks, same JSON as internal/hub/forks.go. A fork is a new project of the forker that starts as a byte-for-byte copy of
// the original's stored uploads (no re-encoding), with its own lanes, people and quota.
//
//   forks:<repoId> = {ids:[forkRepoId...]}   who forked this project (CAS), so listing forks needs no scan
import { HttpError } from '../errors.js';
import { ConflictError } from '../kv.js';
import { ZERO } from '../refs.js';
import { open, defaultTip } from './browse.js';
import { makeRepo } from './nodes.js';
import { ci, noArchive } from './features.js';
import { createWriter, ancestorsOf, allAncestors, countMissing, moveRef } from '../ops.js';
import { loadMeta } from './sync.js';
import { validName } from '../names.js';

const SYNC_MAX = 48 * 2 ** 20, PR_MAX = 8 * 2 ** 20; // what one step may copy: a fork catching up, or a pull request arriving in someone else's project
const fk = (id) => `forks:${id}`;

export const repoIdOf = (c, addr) => c.flat.idOf(addr);

// A project by its address, if this caller may read it (anyone: true skips the access check, for work already agreed to).
export async function openFork(c, address, { anyone = false } = {}) {
  if (typeof address !== 'string') return null;
  if (!anyone) {
    try { return await c.repoAt(address, 'read'); } catch (e) { if (e instanceof HttpError) return null; throw e; }
  }
  const id = await repoIdOf(c, address);
  if (!id) return null;
  const [owner, name] = address.split('/');
  return { repoId: id, node: { owner, name } };
}

export async function forkLink(c, r) {
  const of = r.meta.forkOf;
  if (typeof of !== 'string' || !of) return null;
  const up = await openFork(c, of);
  if (!up) return null;
  const ur = await open({ ...c, target: up });
  const link = { of, by: r.meta.forkedBy ?? '', ahead: 0, behind: 0 };
  try {
    const mine = await allAncestors(r);
    link.ahead = countMissing(mine, await allAncestors(ur));
    const tip = defaultTip(ur);
    if (tip) link.behind = countMissing(await ancestorsOf(ur, tip), mine);
  } catch (e) { if (!(e instanceof HttpError)) throw e; }
  return link;
}

// Copies the commits, folders and file parts of `head` that dst lacks (what a pull request from a fork needs).
export async function fetchInto(c, srcTarget, dstTarget, head, max = PR_MAX) {
  const sr = await open({ ...c, target: srcTarget }), dr = await open({ ...c, target: dstTarget });
  const w = createWriter(c, dstTarget);
  let size = 0;
  const add = (buf) => {
    size += buf.length;
    if (size > max) throw new HttpError(413, "this fork's changes are too big to copy in one step");
    w.add(buf);
  };
  const seenC = new Set(), seenT = new Set(), parts = new Set();
  const cs = [head];
  while (cs.length) {
    const h = cs.pop();
    if (seenC.has(h) || (await dr.rd.has(h))) continue;
    seenC.add(h);
    const cm = await sr.commit(h);
    add(await sr.obj(h));
    cs.push(...cm.parents);
    const ts = [cm.tree];
    while (ts.length) {
      const th = ts.pop();
      if (seenT.has(th) || (await dr.rd.has(th))) continue;
      seenT.add(th);
      const t = await sr.tree(th);
      add(await sr.obj(th));
      for (const d of t.d) ts.push(d.h);
      for (const f of t.f) for (const p of f.c) parts.add(p);
    }
  }
  const need = [...parts];
  for (let i = 0; i < need.length; i += 512) {
    for (const p of await dr.rd.missing(need.slice(i, i + 512))) add(await sr.obj(p));
  }
  await w.flush();
}

async function register(c, parentId, id) {
  for (let i = 0; i < 8; i++) {
    const d = await c.kv.get(fk(parentId));
    const ids = Array.isArray(d?.value?.ids) ? d.value.ids : [];
    if (ids.includes(id)) return;
    try { await c.kv.put(fk(parentId), { ids: [...ids, id].slice(-500) }, { ifVersion: d ? d.version : null }); return; } catch (e) { if (!(e instanceof ConflictError)) throw e; }
  }
}

export async function fork(c) {
  if (!c.principal) throw new HttpError(401, 'sign in first');
  const b = ci(await c.json(1024));
  let name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) name = `${c.target.node.name}-fork`.slice(0, 64);
  validName(name, { top: true });
  const src = c.target, srcAddr = `${src.node.owner}/${src.node.name}`;
  const srcMeta = (await loadMeta(c)).doc;
  const made = await makeRepo(c, name, '', 'private');
  try {
    await c.objects.copyRepo(src.repoId, made.id, { charge: (n) => c.nodes.chargeBytes(null, n, made.id) });
    for (const k of ['refs', 'vc']) { // the very same history, so what was verified for the original is verified here
      const d = await c.kv.get(`${k}:${src.repoId}`);
      if (d) await c.kv.put(`${k}:${made.id}`, d.value);
    }
    const keep = {};
    for (const k of ['description', 'website', 'license', 'topics', 'icon', 'defaultLane', 'theme', 'density', 'links', 'editor', 'readme', 'docsMode', 'pinned']) if (srcMeta[k] !== undefined) keep[k] = srcMeta[k];
    await c.kv.put(`meta:${made.id}`, { ...keep, forkOf: srcAddr, forkedBy: c.principal.name, updated: Math.floor(Date.now() / 1000) });
    await register(c, src.repoId, made.id);
  } catch (e) {
    await c.nodes.remove(c.principal, `${c.principal.name}/${name}`).catch(() => {});
    throw e;
  }
  return new Response(JSON.stringify({ name: made.addr }), { status: 201, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

const WEEK = 7 * 24 * 3600;

export async function forks(c) {
  const r = await open(c);
  const upAll = await allAncestors(r);
  const tip = defaultTip(r);
  const upDef = tip ? await ancestorsOf(r, tip) : new Set();
  const ids = (await c.kv.get(fk(c.target.repoId)))?.value?.ids ?? [];
  const nowS = Math.floor(Date.now() / 1000);
  const out = [];
  for (const id of ids.slice(-100)) {
    const path = await c.nodes.pathOfId(id);
    if (!path) continue;
    let t;
    try { t = await c.nodes.resolve(c.principal, path); } catch { continue; }
    if (t.node.kind !== 'repo') continue;
    const fr = await open({ ...c, target: t });
    const mine = await allAncestors(fr);
    const fc = {
      name: `${t.node.owner}/${t.node.name}`, by: fr.meta.forkedBy ?? t.node.owner, created: Math.floor((t.node.created || 0) / 1000), ahead: 0,
      behind: countMissing(upDef, mine), last: 0, authors: [], weeks: Array(12).fill(0), status: '', lanes: Object.keys(fr.refs.lanes).length,
      description: fr.meta.description ?? '',
    };
    const who = new Set();
    for (const h of mine) {
      if (upAll.has(h)) continue;
      const cm = await fr.commit(h).catch(() => null);
      if (!cm) continue;
      fc.ahead++;
      fc.last = Math.max(fc.last, cm.time);
      const wk = Math.floor((nowS - cm.time) / WEEK);
      if (wk >= 0 && wk < 12) fc.weeks[11 - wk]++;
      who.add(cm.author);
    }
    fc.authors = [...who].sort();
    const age = nowS - fc.last;
    fc.status = fc.ahead === 0 ? 'unchanged' : age < 30 * 86400 ? 'active' : age < 180 * 86400 ? 'quiet' : 'dormant';
    out.push(fc);
  }
  out.sort((a, b) => b.last - a.last || b.created - a.created);
  return { forks: out, upstream: await forkLink(c, r) };
}

// Brings a fork's default lane up to date with the original, when that is a straight move forward.
export async function sync(c) {
  const r = await open(c);
  noArchive(r);
  const up = await openFork(c, r.meta.forkOf);
  if (!up) throw new HttpError(404, "this project isn't a fork of something you can read");
  const ur = await open({ ...c, target: up });
  const tip = defaultTip(ur);
  if (!tip) throw new HttpError(404, 'the original is empty');
  const lane = Object.hasOwn(ur.refs.lanes, ur.meta.defaultLane ?? 'main') ? (ur.meta.defaultLane ?? 'main') : 'main';
  await fetchInto(c, up, c.target, tip, SYNC_MAX);
  const cur = r.refs.lanes[lane];
  if (cur === tip) return { status: 'uptodate' };
  try { await moveRef(c, c.target, { name: lane, old: cur ?? ZERO, to: tip }); } catch (e) {
    if (e instanceof HttpError && e.status === 409) throw new HttpError(409, `"${lane}" has moments of its own, so it can't just move forward: open a pull request from the original, or join it on your machine (${e.message})`);
    throw e;
  }
  return { status: 'moved', lane };
}

