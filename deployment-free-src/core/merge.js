// Three-way merge of lanes, for pull requests. A port of internal/diff.Merge3 and internal/repo/{merge,resolve}.go.
// It never writes conflict markers into a project: a conflict changes nothing and lists the files.
import { HttpError } from './errors.js';
import { diffLines, isBinary, split, flatten } from './api/browse.js';
import { readEntry, ancestorsOf, mergeBase, moveRef } from './ops.js';

const SUF_BINARY = ' (binary: kept yours)';
const SUF_DELETED = ' (edited on one side, deleted on the other: kept the edit)';

// ---- text ----
const changes = (ops) => {
  const out = [];
  let pos = 0, cur = null;
  for (const [t, s] of ops) {
    if (t === '=') { if (cur) { out.push(cur); cur = null; } pos++; }
    else if (t === '-') { cur ??= { a: pos, b: pos, lines: [] }; cur.b++; pos++; }
    else { cur ??= { a: pos, b: pos, lines: [] }; cur.lines.push(s); }
  }
  if (cur) out.push(cur);
  return out;
};
const apply = (base, lo, hi, cs) => {
  const out = [];
  let pos = lo;
  for (const c of cs) { out.push(...base.slice(pos, c.a), ...c.lines); pos = c.b; }
  return out.concat(base.slice(pos, hi));
};
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const touch = (a, b) => a.a <= b.b && b.a <= a.b;

export function merge3(base, ours, theirs, ol, tl) {
  const co = changes(diffLines(base, ours)), ct = changes(diffLines(base, theirs));
  const out = [];
  let pos = 0, i = 0, j = 0, conflicts = 0;
  while (i < co.length || j < ct.length) {
    const fromO = j >= ct.length || (i < co.length && co[i].a <= ct[j].a);
    const cur = fromO ? co[i] : ct[j];
    const other = fromO && j < ct.length ? ct[j] : !fromO && i < co.length ? co[i] : null;
    if (!other || !touch(cur, other)) {
      out.push(...base.slice(pos, cur.a), ...cur.lines);
      pos = cur.b;
      if (fromO) i++; else j++;
      continue;
    }
    let lo = Math.min(cur.a, other.a), hi = Math.max(cur.b, other.b);
    const i0 = i, j0 = j;
    for (let grew = true; grew;) {
      grew = false;
      while (i < co.length && co[i].a <= hi) { hi = Math.max(hi, co[i].b); i++; grew = true; }
      while (j < ct.length && ct[j].a <= hi) { hi = Math.max(hi, ct[j].b); j++; grew = true; }
    }
    const ro = apply(base, lo, hi, co.slice(i0, i)), rt = apply(base, lo, hi, ct.slice(j0, j));
    out.push(...base.slice(pos, lo));
    pos = hi;
    if (eq(ro, rt)) out.push(...ro);
    else if (eq(ro, base.slice(lo, hi))) out.push(...rt);
    else if (eq(rt, base.slice(lo, hi))) out.push(...ro);
    else { conflicts++; out.push('<<<<<<< ' + ol, ...ro, '=======', ...rt, '>>>>>>> ' + tl); }
  }
  out.push(...base.slice(pos));
  return { lines: out, conflicts };
}

export function mergeText(base, ours, theirs, ol, tl) {
  const { lines, conflicts } = merge3(split(base.toString('utf8')), split(ours.toString('utf8')), split(theirs.toString('utf8')), ol, tl);
  let text = lines.join('\n');
  if (lines.length > 0 && (ours.at(-1) === 10 || theirs.at(-1) === 10)) text += '\n';
  return { text, n: conflicts };
}

// ---- files ----
const sameEnt = (a, b) => (!a && !b) || (a && b && a.m === b.m && a.s === b.s && a.c.length === b.c.length && a.c.every((h, i) => h === b.c[i]));

async function mergeFlat(r, w, base, ours, theirs, ol, tl) {
  const res = new Map(), extra = new Map(), conflicts = [];
  const paths = new Set([...base.keys(), ...ours.keys(), ...theirs.keys()]);
  for (const p of paths) {
    const b = base.get(p), o = ours.get(p), t = theirs.get(p);
    if (sameEnt(o, t)) { if (o) res.set(p, o); }
    else if (sameEnt(o, b)) { if (t) res.set(p, t); }
    else if (sameEnt(t, b)) { if (o) res.set(p, o); }
    else if (o && t) {
      const bb = b ? await readEntry(r, b) : Buffer.alloc(0), ob = await readEntry(r, o), tb = await readEntry(r, t);
      res.set(p, o);
      if (isBinary(ob) || isBinary(tb) || isBinary(bb)) { conflicts.push(p + SUF_BINARY); continue; }
      const { text, n } = mergeText(bb, ob, tb, ol, tl);
      if (n > 0) { extra.set(p, Buffer.from(text)); conflicts.push(p); continue; }
      res.set(p, w.entry(Buffer.from(text), o.m));
    } else { res.set(p, o ?? t); conflicts.push(p + SUF_DELETED); }
  }
  conflicts.sort();
  return { res, extra, conflicts };
}

const labels = (lane) => [lane, 'this lane'];
const flatOf = (r, h) => r.commit(h).then((cm) => flatten(r, cm.tree));

// The three-way merge of a lane's tip with a proposed moment, before anything is written.
async function planMerge(r, w, lane, tip, head) {
  const ours = await flatOf(r, tip), theirs = await flatOf(r, head);
  const bh = await mergeBase(r, tip, head);
  const base = bh ? await flatOf(r, bh) : new Map();
  const [ol, tl] = labels(lane);
  return { base, ours, theirs, ...(await mergeFlat(r, w, base, ours, theirs, ol, tl)) };
}

function kindsOf(p) {
  const k = new Map();
  for (const c of p.conflicts) {
    if (p.extra.has(c)) k.set(c, 'text');
    else if (c.endsWith(SUF_BINARY)) k.set(c.slice(0, -SUF_BINARY.length), 'binary');
    else if (c.endsWith(SUF_DELETED)) { const path = c.slice(0, -SUF_DELETED.length); k.set(path, p.ours.has(path) ? 'theirs-deleted' : 'ours-deleted'); }
  }
  return k;
}

export async function conflictsOf(r, w, lane, head) {
  const tip = r.refs.lanes[lane];
  if (!tip) throw new HttpError(409, `no lane "${lane}" to merge into`);
  const p = await planMerge(r, w, lane, tip, head);
  const out = [];
  for (const path of [...kindsOf(p).keys()].sort()) {
    const kind = kindsOf(p).get(path);
    const cf = { path, kind };
    if (kind === 'text') {
      const ob = await readEntry(r, p.ours.get(path)), tb = await readEntry(r, p.theirs.get(path)), mb = p.extra.get(path);
      const ok = (b) => Buffer.from(b.toString('utf8'), 'utf8').equals(b);
      if (ok(ob) && ok(tb) && ok(mb)) Object.assign(cf, { merged: mb.toString('utf8'), ours: ob.toString('utf8'), theirs: tb.toString('utf8') });
      else cf.kind = 'binary';
    }
    out.push(cf);
  }
  return { tip, files: out };
}

async function applyFix(r, w, p, lane, fix) {
  const kinds = kindsOf(p);
  const missing = [...kinds.keys()].filter((k) => !Object.hasOwn(fix, k)).sort();
  const extra = Object.keys(fix).filter((k) => !kinds.has(k)).sort();
  if (missing.length) throw new HttpError(409, `still to settle: ${missing.join(', ')}`);
  if (extra.length) throw new HttpError(409, `these files are not in conflict (the lanes changed since you opened this; reload): ${extra.join(', ')}`);
  const [ol, tl] = labels(lane);
  for (const [path, f] of Object.entries(fix)) {
    if (typeof f?.content === 'string') {
      if (kinds.get(path) !== 'text') throw new HttpError(409, `${path} isn't text the browser can edit: choose a side for it`);
      for (let line of f.content.split('\n')) {
        line = line.replace(/\r$/, '');
        if (line === '<<<<<<< ' + ol || line === '>>>>>>> ' + tl) throw new HttpError(409, `${path} still has a conflict marker (${line})`);
      }
      p.res.set(path, w.entry(Buffer.from(f.content), p.ours.get(path)?.m ?? 0o644));
    } else if (f?.take === 'ours' || f?.take === 'theirs') {
      const e = (f.take === 'ours' ? p.ours : p.theirs).get(path);
      if (e) p.res.set(path, e); else p.res.delete(path);
    } else if (f?.take === 'none') p.res.delete(path);
    else throw new HttpError(409, `${path}: give the finished text, or take: ours, theirs or none`);
  }
}

const equalFlat = (a, b) => a.size === b.size && [...a].every(([p, e]) => sameEnt(e, b.get(p)));

// Folds `head` into lane `base` with join, squash or rebase. dry: only check. Returns {id, fast} or {conflicts}.
export async function mergeInto(c, target, r, w, base, head, how, author, msg, dry = false, fix = null) {
  const tip = r.refs.lanes[base];
  if (!tip) throw new HttpError(409, `no lane "${base}" to merge into`);
  const tipAnc = await ancestorsOf(r, tip);
  const headAnc = await ancestorsOf(r, head);
  if (tipAnc.has(head)) throw new HttpError(409, `nothing to merge: "${base}" already contains every moment of this lane`);
  const ff = headAnc.has(tip);
  let newTip = head;

  if (ff && (how === 'join' || how === 'rebase')) { /* already a straight line: just move the lane */ }
  else if (how === 'rebase') {
    const chain = [];
    for (let h = head; !tipAnc.has(h);) {
      const cm = await r.commit(h);
      if (cm.parents.length > 1) throw new HttpError(409, 'this lane contains a join, so it can\'t be replayed in a straight line: merge it with "squash" or "join" instead');
      chain.push(h);
      if (!cm.parents.length) break;
      h = cm.parents[0];
    }
    chain.reverse();
    let cur = tip, curFlat = await flatOf(r, tip);
    for (const h of chain) {
      const cm = await r.commit(h);
      const parent = cm.parents.length === 1 ? await flatOf(r, cm.parents[0]) : new Map();
      const theirs = await flatOf(r, h);
      const m = await mergeFlat(r, w, parent, curFlat, theirs, base, 'moment ' + h.slice(0, 8));
      if (m.conflicts.length) return { conflicts: m.conflicts };
      if (equalFlat(m.res, curFlat)) continue;
      if (dry) { curFlat = m.res; continue; }
      cur = w.commit({ tree: w.tree(m.res), parents: [cur], author: cm.author, email: cm.email, time: cm.time, msg: cm.msg });
      curFlat = m.res;
    }
    if (cur === tip && !dry) throw new HttpError(409, 'nothing to merge: every change in this lane is already in ' + base);
    newTip = cur;
  } else {
    const plan = await planMerge(r, w, base, tip, head);
    if (plan.conflicts.length && !fix) return { conflicts: plan.conflicts };
    if (plan.conflicts.length) await applyFix(r, w, plan, base, fix);
    else if (fix && Object.keys(fix).length) throw new HttpError(409, 'nothing conflicts any more (the lanes changed since you opened this): reload and merge');
    if (dry) return { conflicts: [] };
    newTip = w.commit({ tree: w.tree(plan.res), parents: how === 'squash' ? [tip] : [tip, head], author, time: Math.floor(Date.now() / 1000), msg });
  }
  if (dry) return { conflicts: [] };
  await w.flush();
  await moveRef(c, target, { name: base, old: tip, to: newTip });
  return { id: newTip, fast: ff && how !== 'squash' };
}
