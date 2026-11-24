// The rest of the project pages, same JSON as internal/hub/{browse,lanes,ide}.go: compare, search, blame, contains, .zip,
// lanes and marks, and editing from the browser. The router has gated c.target at the level each route names.
import { deflateRawSync } from 'node:zlib';
import { HttpError } from '../errors.js';
import { LEVELS } from '../access.js';
import { ZERO, validRefName } from '../refs.js';
import { NotFound } from '../objects.js';
import { loadMeta } from './sync.js';
import { json } from './json.js';
import {
  open, at, refParam, cleanPath, lookup, flatten, toItem, history, isBinary, resolveRef, defaultTip, diffFlat, fileDiffs, diffLines, split, hunks,
} from './browse.js';
import { createWriter, readEntry, moveRef, ancestorsOf, countMissing } from '../ops.js';
import { mergeInto, mergeText } from '../merge.js';
import { listCards, settlePRs } from './threads.js';

// Go reads JSON keys without caring about their case; so do we, one level deep.
export function ci(b) {
  const out = {};
  for (const [k, v] of Object.entries(b)) out[k.charAt(0).toLowerCase() + k.slice(1)] = v;
  return out;
}
const lvl = (c) => LEVELS[c.target.level] ?? 0;
const sortKeys = (m) => [...m.keys()].sort();
const who = (c) => c.principal?.name ?? 'web';
const first = (s) => s.split('\n', 1)[0];

export function noArchive(r) { if (r.meta.archived === true) throw new HttpError(403, 'this project is archived (read-only)'); }

// ---- compare ----
export async function compareFlats(r, af, bf) {
  return fileDiffs(r, af, bf, diffFlat(af, bf).slice(0, 200));
}
const flatOfCommit = async (r, h) => flatten(r, (await r.commit(h)).tree);

export async function compare(c) {
  const q = c.url.searchParams;
  const r = await open(c);
  const { tip: a } = await at(r, q.get('a') ?? '');
  const { tip: b } = await at(r, q.get('b') ?? '');
  const files = await compareFlats(r, await flatOfCommit(r, a), await flatOfCommit(r, b));
  const stop = await ancestorsOf(r, a);
  const moments = [];
  for (const { h, c: cm } of await history(r, b, 300)) if (!stop.has(h)) moments.push(toItem(h, cm));
  return { files, moments, behind: countMissing(stop, await ancestorsOf(r, b)) };
}

// ---- search ----
export async function search(c) {
  const q = c.url.searchParams;
  const r = await open(c);
  const { cm } = await at(r, q.get('ref') ?? '');
  const needle = (q.get('q') ?? '').trim().toLowerCase();
  if (needle.length < 2) throw new HttpError(400, 'type at least 2 characters');
  const flat = await flatten(r, cm.tree);
  const files = [], lines = [];
  let scanned = 0;
  const deadline = Date.now() + 8000;
  for (const p of sortKeys(flat)) {
    if (p.toLowerCase().includes(needle) && files.length < 50) files.push({ path: p });
    const e = flat.get(p);
    if (lines.length >= 100 || e.s > 1 << 20 || scanned > 50 * 2 ** 20 || Date.now() > deadline) continue;
    let b;
    try { b = await readEntry(r, e); } catch (err) { if (err instanceof NotFound) continue; throw err; }
    if (isBinary(b)) continue;
    scanned += b.length;
    const text = b.toString('utf8');
    if (!text.toLowerCase().includes(needle)) continue;
    const all = text.split('\n');
    for (let i = 0; i < all.length && lines.length < 100; i++) {
      if (all[i].toLowerCase().includes(needle)) lines.push({ path: p, line: i + 1, text: all[i].slice(0, 200).trim() });
    }
  }
  return { files, lines };
}

// ---- contains ----
export async function contains(c) {
  const r = await open(c);
  const id = c.url.searchParams.get('id') ?? '';
  const h = await resolveRef(r, id);
  if (!h) throw new HttpError(404, `can't find "${id}"`);
  const has = async (tip) => (await ancestorsOf(r, tip)).has(h);
  const lanes = [], marks = [];
  for (const [n, tip] of Object.entries(r.refs.lanes)) if (await has(tip)) lanes.push(n);
  for (const [n, tip] of Object.entries(r.refs.marks)) if (await has(tip)) marks.push(n);
  return { lanes: lanes.sort(), marks: marks.sort() };
}

// ---- blame ----
const sameEnt = (a, b) => a.m === b.m && a.s === b.s && a.c.length === b.c.length && a.c.every((h, i) => h === b.c[i]);

// Which moment last touched each line (port of Repo.Blame). Renames are not followed.
async function blameLines(r, tip, path) {
  const cm = await r.commit(tip);
  const ent = await lookup(r, cm.tree, path);
  if (!ent) throw new HttpError(400, 'no such file at that moment: ' + path);
  const data = await readEntry(r, ent);
  if (isBinary(data)) throw new HttpError(400, "binary files can't be blamed");
  const lines = split(data.toString('utf8'));
  const out = lines.map(() => null);
  const suspects = new Map([[tip, lines.map((_, i) => ({ final: i, line: i }))]]);
  const kids = new Map([[tip, 0]]);
  for (const stack = [tip]; stack.length;) {
    if (kids.size > 20000) throw new HttpError(413, 'too much history to blame here');
    for (const p of (await r.commit(stack.pop())).parents) {
      if (!kids.has(p)) { kids.set(p, 0); stack.push(p); }
      kids.set(p, kids.get(p) + 1);
    }
  }
  let left = lines.length;
  const queue = [tip];
  while (queue.length && left > 0) {
    const h = queue.shift();
    const cc = await r.commit(h);
    let rest = suspects.get(h) ?? [];
    suspects.delete(h);
    if (rest.length) {
      const cur = await lookup(r, cc.tree, path);
      let curLines = null;
      for (const p of cc.parents) {
        if (!rest.length) break;
        const pe = await lookup(r, (await r.commit(p)).tree, path);
        if (!pe) continue;
        if (cur && sameEnt(pe, cur)) { suspects.set(p, [...(suspects.get(p) ?? []), ...rest]); rest = []; break; }
        curLines ??= split((await readEntry(r, cur)).toString('utf8'));
        const m = new Map();
        let pi = 0, ci = 0;
        for (const [t] of diffLines(split((await readEntry(r, pe)).toString('utf8')), curLines)) {
          if (t === '=') m.set(ci++, pi++); else if (t === '-') pi++; else ci++;
        }
        const still = [];
        for (const s of rest) {
          if (m.has(s.line)) (suspects.get(p) ?? suspects.set(p, []).get(p)).push({ final: s.final, line: m.get(s.line) });
          else still.push(s);
        }
        rest = still;
      }
      for (const s of rest) out[s.final] = h;
      left -= rest.length;
    }
    for (const p of cc.parents) { kids.set(p, kids.get(p) - 1); if (kids.get(p) === 0) queue.push(p); }
  }
  return out;
}

export async function blame(c) {
  const q = c.url.searchParams;
  const r = await open(c);
  const { tip } = await at(r, q.get('ref') ?? '');
  const p = cleanPath(q.get('path'));
  if (p === '') throw new HttpError(400, 'bad path');
  const owners = await blameLines(r, tip, p);
  const idx = new Map(), commits = [];
  const rows = owners.map((h) => {
    if (!idx.has(h)) { idx.set(h, commits.length); commits.push(h); }
    return idx.get(h);
  });
  return { commits: await Promise.all(commits.map(async (h) => toItem(h, await r.commit(h)))), lines: rows };
}

// ---- .zip ----
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let x = n; for (let k = 0; k < 8; k++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1; t[n] = x >>> 0; }
  return t;
})();
const crc32 = (b) => { let x = 0xffffffff; for (let i = 0; i < b.length; i++) x = CRC[(x ^ b[i]) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };

function dosTime(sec) {
  const d = new Date(Math.max(sec, 315532800) * 1000);
  return [(d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1), ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()];
}

const MAX_ZIP = 200 * 2 ** 20;

export async function archive(c) {
  const ref = refParam(c.url.searchParams);
  const r = await open(c);
  const { tip, cm } = await at(r, ref);
  const flat = await flatten(r, cm.tree);
  // a name that could climb out of the folder it is unzipped into is left out
  const paths = sortKeys(flat).filter((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === ''));
  if ([...flat.values()].reduce((s, e) => s + e.s, 0) > MAX_ZIP) throw new HttpError(413, 'this project is too big to download as one .zip here; use `pry clone`');
  const label = (ref || tip.slice(0, 8)).replaceAll('/', '_');
  const file = `${c.target.node.owner}-${c.target.node.name}-${label}.zip`.replace(/[^A-Za-z0-9._-]/g, '_');
  const [dt, dd] = dosTime(cm.time);
  const entries = [];
  let off = 0, i = 0, done = false;
  const stream = new ReadableStream({
    async pull(ctl) {
      try {
        if (done) return ctl.close();
        if (i < paths.length) {
          const p = paths[i++], e = flat.get(p);
          const raw = await readEntry(r, e);
          const comp = raw.length ? deflateRawSync(raw) : Buffer.alloc(0);
          const name = Buffer.from(p), crc = crc32(raw);
          const h = Buffer.alloc(30);
          h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt16LE(raw.length ? 8 : 0, 8);
          h.writeUInt16LE(dt, 10); h.writeUInt16LE(dd, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(name.length, 26);
          entries.push({ name, crc, csize: comp.length, size: raw.length, off, mode: e.m & 0o111 ? 0o755 : 0o644 });
          off += 30 + name.length + comp.length;
          ctl.enqueue(Buffer.concat([h, name, comp]));
          return;
        }
        const parts = [];
        let cdSize = 0;
        for (const e of entries) {
          const h = Buffer.alloc(46);
          h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(0x031e, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x800, 8); h.writeUInt16LE(e.size ? 8 : 0, 10);
          h.writeUInt16LE(dt, 12); h.writeUInt16LE(dd, 14); h.writeUInt32LE(e.crc, 16); h.writeUInt32LE(e.csize, 20); h.writeUInt32LE(e.size, 24);
          h.writeUInt16LE(e.name.length, 28); h.writeUInt32LE(((0o100000 | e.mode) << 16) >>> 0, 38); h.writeUInt32LE(e.off, 42);
          parts.push(h, e.name); cdSize += 46 + e.name.length;
        }
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(off, 16);
        parts.push(end);
        ctl.enqueue(Buffer.concat(parts));
        done = true;
      } catch (err) { ctl.error(err); }
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${file}"` } });
}

// ---- lanes and marks ----
export function defaultLaneName(r) {
  const lanes = r.refs.lanes;
  if (Object.hasOwn(lanes, r.meta.defaultLane ?? 'main')) return r.meta.defaultLane ?? 'main';
  if (Object.hasOwn(lanes, 'main')) return 'main';
  return Object.keys(lanes).sort()[0] ?? '';
}

// An admin may delete any lane; someone with write access only one whose moments are all in `by` already.
async function mayDrop(c, r, tip, by) {
  if (lvl(c) >= LEVELS.admin) return true;
  const bt = r.refs.lanes[by];
  return !!bt && (await ancestorsOf(r, bt)).has(tip);
}

export async function lanes(c) {
  const r = await open(c);
  const def = defaultLaneName(r);
  const defAnc = def ? await ancestorsOf(r, r.refs.lanes[def]) : null;
  const open_ = new Map();
  for (const t of await listCards(c)) if (t.kind === 'pr' && t.state === 'open' && !t.headRepo) open_.set(t.headLane, t.n);
  const canWrite = lvl(c) >= LEVELS.write && r.meta.archived !== true;
  const out = [];
  for (const [name, tip] of Object.entries(r.refs.lanes)) {
    const li = { name, tip, time: 0, author: '', msg: '', ahead: 0, behind: 0, default: name === def, merged: false, pr: open_.get(name) ?? 0, canDelete: false };
    try { const cm = await r.commit(tip); li.time = cm.time; li.author = cm.author; li.msg = first(cm.msg); } catch (e) { if (!(e instanceof NotFound)) throw e; }
    try {
      const anc = await ancestorsOf(r, tip);
      if (defAnc) { li.ahead = countMissing(anc, defAnc); li.behind = countMissing(defAnc, anc); }
    } catch (e) { if (!(e instanceof HttpError)) throw e; }
    li.merged = !li.default && li.ahead === 0;
    li.canDelete = canWrite && !li.default && (li.merged || lvl(c) >= LEVELS.admin);
    out.push(li);
  }
  out.sort((a, b) => b.time - a.time || (a.name < b.name ? -1 : 1));
  return { default: def, lanes: out, canMerge: canWrite, canAdmin: lvl(c) >= LEVELS.admin && r.meta.archived !== true };
}

export async function lanesBulk(c) {
  const b = ci(await c.json(1 << 16));
  const r0 = await open(c);
  noArchive(r0);
  if (b.op !== 'merge' && b.op !== 'delete') throw new HttpError(400, 'op must be merge or delete');
  if (!Array.isArray(b.lanes) || !b.lanes.length || b.lanes.length > 200 || !b.lanes.every((x) => typeof x === 'string')) throw new HttpError(400, 'pick between 1 and 200 lanes');
  const def = defaultLaneName(r0);
  const into = typeof b.into === 'string' && b.into ? b.into : def;
  let how = typeof b.how === 'string' && b.how ? b.how : 'join';
  if (b.op === 'merge') {
    if (!Object.hasOwn(r0.refs.lanes, into)) throw new HttpError(404, `no lane "${into}" to merge into`);
    if (!['join', 'squash', 'rebase'].includes(how)) throw new HttpError(400, 'how must be join, squash or rebase');
  }
  const me = who(c);
  const drop = async (r, lane, tip, by, merged) => {
    if (lane === def) return { lane, status: 'kept', detail: "that's the default lane; pick another default first" };
    if (!merged && !(await mayDrop(c, r, tip, by))) return { lane, status: 'denied', detail: `only an admin can delete a lane that isn't merged into ${by} yet` };
    try { await moveRef(c, c.target, { name: lane, old: tip, to: ZERO, force: true }); } catch (e) { return { lane, status: 'error', detail: e.message }; }
    return null;
  };

  const seen = new Set(), out = [];
  for (const lane of b.lanes) {
    if (seen.has(lane)) continue;
    seen.add(lane);
    const r = await open(c); // lanes move as we go
    const tip = r.refs.lanes[lane];
    if (!tip) { out.push({ lane, status: 'missing', detail: 'no such lane' }); continue; }
    const res = { lane };
    if (b.op === 'delete') {
      const bad = await drop(r, lane, tip, def, false);
      if (bad) { out.push(bad); continue; }
      out.push({ lane, status: 'deleted', deleted: true });
      continue;
    }
    if (lane === into) { out.push({ lane, status: 'kept', detail: "that's the lane everything is merged into" }); continue; }
    const intoTip = r.refs.lanes[into];
    if ((await ancestorsOf(r, intoTip)).has(tip)) {
      res.status = 'already'; res.detail = `already in ${into}`;
      await settlePRs(c, lane, into, how, me, ZERO, intoTip);
    } else {
      let mr;
      try { mr = await mergeInto(c, c.target, r, createWriter(c, c.target), into, tip, how, me, `Merge lane ${lane} into ${into}`); } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out.push({ lane, status: 'error', detail: e.message }); continue;
      }
      if (mr.conflicts?.length) { out.push({ lane, status: 'conflict', detail: `these files clash with ${into}; nothing was changed`, files: [...mr.conflicts].sort() }); continue; }
      res.status = 'merged';
      await settlePRs(c, lane, into, how, me, intoTip, mr.id);
    }
    if (b.deleteAfter === true) {
      const bad = await drop(await open(c), lane, tip, into, true);
      if (bad) res.detail = `${res.detail ?? ''} (not deleted: ${bad.detail})`.trim(); else res.deleted = true;
    }
    out.push(res);
  }
  return { results: out };
}

export async function refEdit(c) {
  const b = ci(await c.json(8192));
  const op = String(b.op ?? ''), name = String(b.name ?? '');
  if ((op === 'mark.delete' || op === 'lane.default') && lvl(c) < LEVELS.admin) throw new HttpError(403, 'you need admin access');
  const r = await open(c);
  noArchive(r);
  const def = r.meta.defaultLane ?? 'main';
  switch (op) {
    case 'lane.create': case 'mark.create': {
      const kind = op === 'mark.create' ? 'marks' : 'lanes';
      const from = typeof b.from === 'string' ? b.from : '';
      const tip = from ? await resolveRef(r, from) : defaultTip(r);
      if (!tip) throw new HttpError(404, `can't find "${from}"`);
      if (!validRefName(name)) throw new HttpError(400, 'invalid name (letters, digits, . _ - / only)');
      if (Object.hasOwn(r.refs[kind], name)) throw new HttpError(409, `${kind === 'lanes' ? 'lane' : 'mark'} "${name}" already exists`);
      await moveRef(c, c.target, { kind, name, old: ZERO, to: tip });
      break;
    }
    case 'lane.delete': {
      if (name === def) throw new HttpError(400, "that's the default lane; pick another default first");
      const tip = r.refs.lanes[name];
      if (!tip) throw new HttpError(404, `no lane "${name}"`);
      if (!(await mayDrop(c, r, tip, def))) throw new HttpError(403, `only an admin can delete a lane that isn't merged into ${def} yet`);
      await moveRef(c, c.target, { name, old: tip, to: ZERO, force: true });
      break;
    }
    case 'mark.delete': {
      const tip = r.refs.marks[name];
      if (!tip) throw new HttpError(404, `no mark "${name}"`);
      await moveRef(c, c.target, { kind: 'marks', name, old: tip, to: ZERO, force: true });
      break;
    }
    case 'lane.default': {
      if (!Object.hasOwn(r.refs.lanes, name)) throw new HttpError(404, `no lane "${name}"`);
      const cur = await loadMeta(c);
      await c.kv.put('meta:' + c.target.repoId, { ...cur.doc, defaultLane: name, updated: Math.floor(Date.now() / 1000) }, { ifVersion: cur.version });
      break;
    }
    default: throw new HttpError(400, 'unknown op');
  }
  return { ok: true };
}

// ---- editing from the browser ----

// Files someone else changed on the lane after the editor loaded them. Saving over them blindly would erase that work.
async function staleEdits(r, tip, flat, changes) {
  const flats = new Map(), out = [];
  for (const ch of changes) {
    let p;
    try { p = cleanPath(ch.path); } catch { continue; }
    if (!ch.base || (ch.op && ch.op !== 'write') || !p || ch.encoding === 'base64') continue;
    const bid = await resolveRef(r, String(ch.base));
    if (!bid) throw new HttpError(409, `the starting point "${ch.base}" of ${p} is unknown`);
    if (bid === tip) continue;
    if (!flats.has(bid)) flats.set(bid, await flatOfCommit(r, bid));
    const be = flats.get(bid).get(p), te = flat.get(p);
    if (!be === !te && (!be || sameEnt(be, te))) continue; // the lane hasn't touched this file
    const bb = be ? await readEntry(r, be) : Buffer.alloc(0);
    let tb = Buffer.alloc(0);
    if (te) {
      tb = await readEntry(r, te);
      if (tb.toString('utf8') === ch.content) continue; // the lane already holds exactly this text
      if (isBinary(tb)) throw new HttpError(409, `${p} was replaced on the lane by a file that isn't text`);
    }
    const sf = { path: p, ours: tb.toString('utf8'), gone: !te, merged: ch.content ?? '', conflicts: 0 };
    if (te) {
      const m = mergeText(bb, tb, Buffer.from(ch.content ?? ''), "the lane's version", 'your version');
      sf.merged = m.text; sf.conflicts = m.n;
    }
    out.push(sf);
  }
  return out;
}

export async function commit(c) {
  const b = ci(await c.json(c.config.maxBody));
  const r = await open(c);
  noArchive(r);
  const message = String(b.message ?? '').trim();
  const changes = Array.isArray(b.changes) ? b.changes.filter((x) => x && typeof x === 'object').map(ci) : [];
  if (!message || !changes.length || changes.length > 500 || message.length > 5000) throw new HttpError(400, 'a message and at least one change are required');
  const lane = typeof b.lane === 'string' && b.lane ? b.lane : (r.meta.defaultLane ?? 'main');
  if (!validRefName(lane)) throw new HttpError(400, 'invalid lane name');
  const tip = r.refs.lanes[lane];
  let flat = new Map();
  if (tip) {
    flat = await flatOfCommit(r, tip);
    const stale = await staleEdits(r, tip, flat, changes);
    if (stale.length) {
      return json(409, { error: 'Someone changed these files on the lane after you opened them. Nothing was saved; your edits are folded into the newest version for you to check.', stale, tip });
    }
  } else if (Object.keys(r.refs.lanes).length) throw new HttpError(404, `no lane "${lane}"`);

  const w = createWriter(c, c.target);
  for (const ch of changes) {
    const p = cleanPath(ch.path);
    if (!p) throw new HttpError(400, `bad path "${ch.path}"`);
    const op = ch.op || 'write';
    if (op === 'write') {
      let data;
      if (ch.encoding === 'base64') {
        if (typeof ch.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(ch.content)) throw new HttpError(400, `${p}: bad base64`);
        data = Buffer.from(ch.content, 'base64');
      } else data = Buffer.from(String(ch.content ?? ''));
      for (const k of flat.keys()) if (k.startsWith(p + '/')) throw new HttpError(400, `${p} is a folder`);
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) if (flat.has(parts.slice(0, i).join('/'))) throw new HttpError(400, `${parts.slice(0, i).join('/')} is a file`);
      flat.set(p, w.entry(data, flat.get(p)?.m ?? 0o644));
    } else if (op === 'delete') {
      if (flat.delete(p)) continue;
      let found = false;
      for (const k of [...flat.keys()]) if (k.startsWith(p + '/')) { flat.delete(k); found = true; }
      if (!found) throw new HttpError(404, `nothing at ${p}`);
    } else if (op === 'rename') {
      const from = cleanPath(ch.from);
      if (!from) throw new HttpError(400, 'bad source path');
      let moved = false;
      for (const [k, e] of [...flat]) {
        if (k === from) { flat.delete(k); flat.set(p, e); moved = true; } else if (k.startsWith(from + '/')) { flat.delete(k); flat.set(p + k.slice(from.length), e); moved = true; }
      }
      if (!moved) throw new HttpError(404, `nothing at ${from}`);
    } else throw new HttpError(400, `unknown change op "${ch.op}"`);
  }
  const id = w.commit({ tree: w.tree(flat), parents: tip ? [tip] : [], author: who(c), time: Math.floor(Date.now() / 1000), msg: message });
  await w.flush();
  await moveRef(c, c.target, { name: lane, old: tip ?? ZERO, to: id });
  return { id };
}

// Old and new text -> the diff shape of the moment page, so the editor can show unsaved changes.
export async function textDiff(c) {
  const b = ci(await c.json(c.config.maxBody));
  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 200).map((f) => ci(f ?? {}));
  const out = files.map((f) => {
    const fd = { path: String(f.path ?? ''), kind: f.added ? 'added' : f.removed ? 'removed' : 'modified', add: 0, del: 0 };
    const o = String(f.old ?? ''), n = String(f.new ?? '');
    if (o.length > 2 << 20 || n.length > 2 << 20) return { ...fd, tooBig: true };
    const ops = diffLines(split(o), split(n));
    for (const [t] of ops) { if (t === '+') fd.add++; else if (t === '-') fd.del++; }
    const hs = hunks(ops, 3);
    return hs.length ? { ...fd, hunks: hs } : fd;
  });
  return { files: out };
}

// Already stored once and compressed as small as the format allows: there is nothing more to squeeze here.
export async function squeeze(c) {
  const n = await c.objects.usage(c.target.repoId);
  return { Before: n, After: n };
}

