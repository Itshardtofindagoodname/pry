// Refs (one CAS-updated doc per repo), commit/tree parsing, closure check and ancestry. Mirrors Repo.UpdateRef in
// internal/repo/sync.go. Docs: refs:<repoId> = {lanes:{}, marks:{}, default}; vc:<repoId> = {c:[commit...]} = recent
// commits whose whole history and trees were verified present (later walks stop there).
//
// INVARIANT: the closure walk trusts ONLY tips in vc:<repoId>, which updateRef adds after its own successful check.
// Ref targets themselves are never stop points, so a ref written into KV by any other path (fork, import, restore,
// a bug) can never make an incomplete history look complete. Such a path must call updateRef or verify on its own.
import { ConflictError, kvGetMany } from './kv.js';
import { HttpError } from './errors.js';
import { LEVELS } from './access.js';
import { HEX_RE } from './wire.js';
import { NotFound, TooMuch, checkRepoId } from './objects.js';

export const ZERO = '0'.repeat(64);
export const MAX_COMMITS = 20000;
export const MAX_OBJECTS = 200000;
const MAX_REFS = 2000, MAX_VERIFIED = 512, RETRIES = 8;
const TOO_LARGE = 'too large to verify in one update; push in smaller steps';

const own = (o, k) => Object.hasOwn(o, k);
const isHex = (h) => typeof h === 'string' && HEX_RE.test(h);
const short = (h) => h.slice(0, 8);
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (what) => { throw new HttpError(400, what); };

// Same rule as Go ValidName.
const LANE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export function validRefName(n) {
  return typeof n === 'string' && n.length <= 255 && LANE_RE.test(n) && !n.includes('..') && !n.endsWith('/') && !n.endsWith('.lock') && !n.includes('//');
}

// STRICT parsing. Go's encoding/json matches keys case-insensitively, merges repeated keys into what it already
// decoded (a second "f" array updates the first one's elements in place) and is lenient where JS differs, so anything
// that could be read two ways is refused BEFORE JSON.parse runs: checkJson() walks the raw text once and rejects bad
// structure, a key repeated in the same object (compared after decoding escapes, so "f" spelled with a \u escape equals "f"), any number
// that is not a plain integer token (no '.', 'e', 'E') and nesting deeper than MAX_DEPTH. After parsing, only the exact
// lowercase keys of the Go struct tags are allowed (no unknown, differently-cased or null fields), integers must be in
// the Go type's range, hashes must be exactly 64 lowercase hex chars, and a BOM is refused.
const MAX_DEPTH = 32; // real folders and moments nest 3 deep
const NUM_RE = /-?(?:0|[1-9][0-9]*)/y;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;

// Linear-time, iterative (no recursion, so deep input cannot overflow the stack). Returns false on anything odd.
export function checkJson(s) {
  const n = s.length, stack = []; // per open container: Set of keys (object) or null (array)
  let i = 0;
  const ws = () => { while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++; };
  const str = () => { // at '"'; returns the raw token or null
    const start = i++;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 0x22) return s.slice(start, ++i);
      if (c < 0x20) return null;
      if (c !== 0x5c) { i++; continue; }
      const e = s[i + 1];
      if (e === 'u') { if (!HEX4_RE.test(s.slice(i + 2, i + 6))) return null; i += 6; }
      else if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
      else return null;
    }
    return null;
  };
  const key = () => { // in an object, at a key; checks for duplicates
    ws();
    if (s[i] !== '"') return false;
    const tok = str();
    if (tok === null) return false;
    const k = JSON.parse(tok), keys = stack[stack.length - 1];
    if (keys.has(k)) return false;
    keys.add(k);
    ws();
    if (s[i] !== ':') return false;
    i++;
    return true;
  };
  for (;;) {
    // read one value
    ws();
    const c = s[i];
    if (c === '{' || c === '[') {
      if (stack.length >= MAX_DEPTH) return false;
      i++;
      ws();
      if (s[i] === (c === '{' ? '}' : ']')) i++;
      else {
        stack.push(c === '{' ? new Set() : null);
        if (c === '{' && !key()) return false;
        continue;
      }
    } else if (c === '"') { if (str() === null) return false; }
    else if (c === '-' || (c >= '0' && c <= '9')) {
      NUM_RE.lastIndex = i;
      if (!NUM_RE.test(s)) return false;
      i = NUM_RE.lastIndex;
      if (s[i] === '.' || s[i] === 'e' || s[i] === 'E') return false;
    } else {
      const lit = ['true', 'false', 'null'].find((l) => s.startsWith(l, i));
      if (!lit) return false;
      i += lit.length;
    }
    // after a value: close containers or move to the next element
    for (;;) {
      ws();
      if (!stack.length) return i === n;
      const top = stack[stack.length - 1];
      if (s[i] === ',') { i++; if (top && !key()) return false; break; }
      if (s[i] === (top ? '}' : ']')) { i++; stack.pop(); continue; }
      return false;
    }
  }
}

function json(bytes, what) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } // a kept BOM fails checkJson
  catch { bad(`${what} is not valid UTF-8`); }
  if (!checkJson(text)) bad(`${what} is not valid JSON`);
  return JSON.parse(text);
}
const onlyKeys = (o, allowed) => isObj(o) && Object.keys(o).every((k) => allowed.includes(k));
const opt = (v, ok) => v === undefined || ok(v);
const isStr = (v) => typeof v === 'string';
const hexList = (max) => (v) => Array.isArray(v) && v.length <= max && v.every(isHex);
const U32 = (v) => Number.isInteger(v) && v >= 0 && v < 2 ** 32 && !Object.is(v, -0);

export function parseCommit(bytes) {
  const c = json(bytes, 'moment');
  if (!onlyKeys(c, ['tree', 'parents', 'author', 'email', 'time', 'msg']) || !isHex(c.tree) || !opt(c.parents, hexList(1000))
    || !opt(c.author, isStr) || !opt(c.email, isStr) || !opt(c.msg, isStr) || !opt(c.time, Number.isSafeInteger)) bad('malformed moment');
  return { tree: c.tree, parents: c.parents ?? [], author: c.author ?? '', email: c.email ?? '', time: c.time ?? 0, msg: c.msg ?? '' };
}

export function parseTree(bytes) {
  const t = json(bytes, 'folder');
  if (!onlyKeys(t, ['d', 'f']) || !opt(t.d, Array.isArray) || !opt(t.f, Array.isArray)) bad('malformed folder');
  const d = t.d ?? [], f = t.f ?? [];
  for (const e of d) if (!onlyKeys(e, ['n', 'h']) || !isStr(e.n) || !isHex(e.h)) bad('malformed folder');
  for (const e of f) {
    if (!onlyKeys(e, ['n', 'm', 's', 'c']) || !isStr(e.n) || !opt(e.m, U32) || !opt(e.s, Number.isSafeInteger) || !opt(e.c, hexList(MAX_OBJECTS))) bad('malformed folder');
  }
  return { d: d.map((e) => ({ n: e.n, h: e.h })), f: f.map((e) => ({ n: e.n, m: e.m ?? 0, s: e.s ?? 0, c: e.c ?? [] })) };
}

function readRefs(v) {
  const r = isObj(v) ? v : {};
  return { lanes: isObj(r.lanes) ? r.lanes : {}, marks: isObj(r.marks) ? r.marks : {}, default: typeof r.default === 'string' ? r.default : 'main' };
}

export async function getRefs(kv, repoId) {
  const d = await kv.get(`refs:${checkRepoId(repoId)}`);
  return readRefs(d?.value);
}

async function getOne(rd, h, what) {
  try { return (await rd.get([h]))[0].data; }
  catch (e) {
    if (e instanceof NotFound) bad(`incomplete upload: ${what} ${short(h)} is missing`);
    if (e instanceof TooMuch) bad(TOO_LARGE); // the walk needs more packs than one request may download
    throw e;
  }
}
const commitOf = async (rd, h) => parseCommit(await getOne(rd, h, 'moment'));

// All ancestors of tip (tip included), bounded.
export async function ancestors(objects, repoId, tip, rd = objects.reader(repoId)) {
  const seen = new Set([tip]), st = [tip];
  while (st.length) {
    if (seen.size > MAX_COMMITS) bad(TOO_LARGE);
    for (const p of (await commitOf(rd, st.pop())).parents) if (!seen.has(p)) { seen.add(p); st.push(p); }
  }
  return seen;
}

// Breadth-first from b through parents until a is found; false when not found within the bound.
async function isAncestor(rd, a, b) {
  const seen = new Set([b]), q = [b];
  for (let i = 0; i < q.length; i++) {
    if (q[i] === a) return true;
    if (i >= MAX_COMMITS) return false;
    for (const p of (await commitOf(rd, q[i])).parents) if (!seen.has(p)) { seen.add(p); q.push(p); }
  }
  return false;
}

// Every commit, tree and chunk reachable from tip must be indexed; walks stop at commits in `stop`.
// Trees and chunks have SEPARATE seen sets: a hash listed as a chunk somewhere must still be walked if it is also
// listed as a folder elsewhere (otherwise objects below it would escape the check).
async function verifyClosure(rd, tip, stop) {
  const seenC = new Set(), seenT = new Set(), seenK = new Set(), st = [tip];
  const add = (set, h) => {
    if (set.has(h)) return false;
    set.add(h);
    if (seenT.size + seenK.size > MAX_OBJECTS) bad(TOO_LARGE);
    return true;
  };
  while (st.length) {
    const h = st.pop();
    if (seenC.has(h) || stop.has(h)) continue;
    seenC.add(h);
    if (seenC.size > MAX_COMMITS) bad(TOO_LARGE);
    const c = await commitOf(rd, h);
    st.push(...c.parents);
    const trees = add(seenT, c.tree) ? [c.tree] : [];
    while (trees.length) {
      const t = parseTree(await getOne(rd, trees.pop(), 'folder'));
      for (const e of t.d) if (add(seenT, e.h)) trees.push(e.h);
      for (const e of t.f) for (const x of e.c) add(seenK, x);
    }
  }
  // Chunks are only checked for presence, against the reader's cached index shards (one getMany in total).
  const miss = await rd.missing([...seenK]);
  if (miss.length) bad(`incomplete upload: object ${short(miss[0])} is missing`);
}

// first = the doc already read for attempt 1 (saves a command); later attempts re-read after a ConflictError.
async function casLoop(kv, key, first, fn) {
  for (let i = 0; i < RETRIES; i++) {
    const d = i === 0 ? first : await kv.get(key);
    const next = await fn(d?.value);
    if (next === undefined) return;
    try { await kv.put(key, next, { ifVersion: d ? d.version : null }); return true; }
    catch (e) { if (!(e instanceof ConflictError)) throw e; }
  }
  throw new HttpError(409, 'ref changed while you were working; retry');
}

export async function updateRef({ kv, objects, repoId, kind, name, old, new: nu, force = false, level, archived }) {
  checkRepoId(repoId);
  if (kind !== 'lanes' && kind !== 'marks') bad('bad ref kind');
  if (!validRefName(name)) bad(`invalid name (letters, digits, . _ - / only)`);
  if (!isHex(old) || !isHex(nu)) bad('bad hash');
  if (!((LEVELS[level] ?? 0) >= LEVELS.write)) throw new HttpError(403, 'you can only read this repo');
  if (archived) throw new HttpError(403, 'this repo is archived');
  if (force && level !== 'admin') throw new HttpError(403, 'only an admin can force');
  const one = kind.slice(0, -1);
  const rd = objects.reader(repoId, { all: true }); // a walk touches every shard: fetch all 16 in one command
  const [rdoc, vd] = await kvGetMany(kv, [`refs:${repoId}`, `vc:${repoId}`]);
  const verified = new Set(Array.isArray(vd?.value?.c) ? vd.value.c.filter(isHex) : []);
  let checked = false, after;

  const wrote = await casLoop(kv, `refs:${repoId}`, rdoc, async (v) => {
    const refs = readRefs(v);
    const cur = own(refs[kind], name) && isHex(refs[kind][name]) ? refs[kind][name] : ZERO;
    if (nu === ZERO) {
      if (cur !== old && !force) throw new HttpError(409, 'ref changed while you were working; retry');
      if (cur === ZERO) bad(`${one} "${name}" does not exist`);
      delete refs[kind][name];
      return (after = refs);
    }
    if (cur !== old && !force) throw new HttpError(409, `${one} "${name}" moved on the remote (it is not at ${short(old)}); pull first`);
    if (cur === nu) return undefined; // already there: nothing to write
    parseCommit(await getOne(rd, nu, 'target moment'));
    if (kind === 'lanes' && cur !== ZERO && !force && !(await isAncestor(rd, cur, nu))) {
      throw new HttpError(409, `lane "${name}" would lose moments (not a fast-forward); pull and join first, or push --force`);
    }
    if (!checked) {
      await verifyClosure(rd, nu, verified); // see INVARIANT at the top
      checked = true; // objects are never deleted, so a retry after a CAS conflict need not walk again
    }
    if (!own(refs[kind], name) && Object.keys(refs.lanes).length + Object.keys(refs.marks).length >= MAX_REFS) bad('too many refs');
    refs[kind][name] = nu;
    return (after = refs);
  });

  if (wrote && nu !== ZERO && !verified.has(nu)) {
    // Best effort: losing this record only makes a later walk longer, never weaker.
    const live = new Set([...Object.values(after.lanes), ...Object.values(after.marks)]);
    await casLoop(kv, `vc:${repoId}`, vd, (v) => {
      const c = Array.isArray(v?.c) ? v.c.filter(isHex) : [];
      if (c.includes(nu)) return undefined;
      c.push(nu);
      while (c.length > MAX_VERIFIED) { const i = c.findIndex((h) => !live.has(h)); c.splice(i < 0 ? 0 : i, 1); } // evict non-ref tips first
      return { c };
    }).catch(() => {});
  }
}
