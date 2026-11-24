// Pull requests and issues, same JSON as internal/hub/{threads,resolve}.go and internal/repo/threads.go.
//
// KV layout (per project):
//   thx:<repoId>      {next, cards:{n: card}}   the list page, and the counter (numbers are never reused)
//   th:<repoId>:<n>   the whole thread          the conversation
// Every change to a thread is a compare-and-swap on its own document, then the card is refreshed. A card that falls
// behind only makes the list stale for a moment; the thread itself is always right.
import { HttpError } from '../errors.js';
import { ConflictError } from '../kv.js';
import { LEVELS } from '../access.js';
import { ZERO } from '../refs.js';
import { open, cleanPath, toItem, history, flatten } from './browse.js';
import { createWriter, ancestorsOf, mergeBase, countMissing } from '../ops.js';
import { mergeInto, conflictsOf } from '../merge.js';
import { compareFlats, ci, noArchive } from './features.js';
import { fetchInto, openFork, repoIdOf } from './forks.js';

const MAX_THREADS = 1000, MAX_EVENTS = 500, MAX_DOC = 900_000, RETRIES = 8;
const ik = (id) => `thx:${id}`;
const tk = (id, n) => `th:${id}:${n}`;
const now = () => Math.floor(Date.now() / 1000);
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const lvl = (c) => LEVELS[c.target.level] ?? 0;
const canWrite = (c) => lvl(c) >= LEVELS.write;
const first = (s) => s.split('\n', 1)[0];
const user = (c) => { if (!c.principal) throw new HttpError(401, 'sign in first'); return c.principal; };

// ---- cards ----
function reviewState(t) {
  const latest = new Map();
  for (const e of t.events) if (e.kind === 'review' && (e.verdict === 'approve' || e.verdict === 'changes')) latest.set(e.author, e.verdict);
  let out = '';
  for (const v of latest.values()) { if (v === 'changes') return 'changes'; out = 'approved'; }
  return out;
}

export function cardOf(t) {
  const card = {
    n: t.n, kind: t.kind, title: t.title, state: t.state, author: t.author, created: t.created, updated: t.updated, labels: t.labels,
    summary: (t.summary ?? '').slice(0, 200), replies: t.events.filter((e) => e.kind === 'comment' || e.kind === 'review').length,
  };
  if (t.headRepo) card.headRepo = t.headRepo;
  if (t.headLane) card.headLane = t.headLane;
  if (t.baseLane) card.baseLane = t.baseLane;
  if (t.kind === 'pr' && reviewState(t)) card.review = reviewState(t);
  return card;
}

// ---- storage ----
async function readIndex(kv, id) {
  const d = await kv.get(ik(id));
  const v = d?.value;
  return { next: Number.isInteger(v?.next) ? v.next : 0, cards: v && typeof v.cards === 'object' && v.cards ? v.cards : {}, version: d ? d.version : null };
}

async function writeCard(kv, id, n, card) {
  for (let i = 0; i < RETRIES; i++) {
    const x = await readIndex(kv, id);
    x.cards[n] = card;
    try { await kv.put(ik(id), { next: Math.max(x.next, n), cards: x.cards }, { ifVersion: x.version }); return; } catch (e) { if (!(e instanceof ConflictError)) throw e; }
  }
}

export async function listCards(c, id = c.target.repoId) {
  return Object.values((await readIndex(c.kv, id)).cards).sort((a, b) => b.updated - a.updated || b.n - a.n);
}

async function getThread(c, n, id = c.target.repoId) {
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'no such item');
  const d = await c.kv.get(tk(id, n));
  if (!d) throw new HttpError(404, `no item #${n}`);
  return d.value;
}

async function newThread(c, t) {
  const id = c.target.repoId;
  for (let i = 0; i < RETRIES; i++) {
    const x = await readIndex(c.kv, id);
    if (Object.keys(x.cards).length >= MAX_THREADS) throw new HttpError(409, 'this project has reached its limit of pull requests and issues');
    t.n = x.next + 1;
    t.created = t.updated = now();
    x.cards[t.n] = cardOf(t);
    try { await c.kv.put(ik(id), { next: t.n, cards: x.cards }, { ifVersion: x.version }); } catch (e) { if (e instanceof ConflictError) continue; throw e; }
    await c.kv.put(tk(id, t.n), t);
    return t;
  }
  throw new HttpError(409, 'busy, try again');
}

export function addEvent(t, e) {
  if (t.events.length >= MAX_EVENTS) throw new HttpError(409, 'this conversation is full');
  t.events.push({ id: t.events.length + 1, time: now(), ...e });
}

// fn changes the thread (throws to refuse); returning false means nothing changed and nothing is written.
export async function updateThread(c, n, fn, id = c.target.repoId) {
  for (let i = 0; i < RETRIES; i++) {
    const d = await c.kv.get(tk(id, n));
    if (!d) throw new HttpError(404, 'no such item');
    const t = d.value;
    if ((await fn(t)) === false) return t;
    t.updated = now();
    if (JSON.stringify(t).length > MAX_DOC) throw new HttpError(413, 'this conversation is too long');
    try { await c.kv.put(tk(id, n), t, { ifVersion: d.version }); } catch (e) { if (e instanceof ConflictError) continue; throw e; }
    await writeCard(c.kv, id, n, cardOf(t));
    return t;
  }
  throw new HttpError(409, 'busy, try again');
}

const cleanLabels = (l) => {
  const out = [];
  for (let x of Array.isArray(l) ? l : []) {
    if (typeof x !== 'string') continue;
    x = x.trim().toLowerCase();
    if (x && x.length <= 30 && !out.includes(x) && out.length < 10) out.push(x);
  }
  return out;
};

const num = (c) => Number.parseInt(c.params.n, 10);
const canEditThread = (c, t) => canWrite(c) || (c.principal && c.principal.name === t.author);
const addr = (c) => `${c.target.node.owner}/${c.target.node.name}`;

// ---- list / create ----
export async function list(c) {
  const q = c.url.searchParams;
  const kind = q.get('kind') ?? '', state = q.get('state') || 'open';
  const counts = { pr: { open: 0, done: 0 }, issue: { open: 0, done: 0 } };
  const items = [];
  for (const t of await listCards(c)) {
    counts[t.kind === 'pr' ? 'pr' : 'issue'][t.state === 'open' ? 'open' : 'done']++;
    if ((!kind || t.kind === kind) && (state === 'all' || (state === 'open') === (t.state === 'open'))) items.push(t);
  }
  return { items, counts };
}

// Checks the lanes, copies a fork's moments into this project and fills in the pull request.
async function preparePR(c, r, t, headRepo, headLane, baseLane) {
  baseLane ||= r.meta.defaultLane ?? 'main';
  const baseTip = r.refs.lanes[baseLane];
  if (!baseTip) throw new HttpError(404, `there is no lane "${baseLane}" in ${addr(c)} to merge into`);
  let hr = r, hname = '', headTarget = c.target;
  if (headRepo && headRepo !== addr(c)) {
    headTarget = await openFork(c, headRepo);
    if (!headTarget) throw new HttpError(404, `no project named "${headRepo}"`);
    if (headTarget.repoId !== c.target.repoId) {
      if (!(await isForkOf(c, headTarget.repoId, c.target.repoId))) throw new HttpError(400, 'a pull request can come from this project or from a fork of it');
      hname = `${headTarget.node.owner}/${headTarget.node.name}`;
      hr = await open({ ...c, target: headTarget });
    }
  }
  const head = hr.refs.lanes[headLane];
  if (!head) throw new HttpError(404, `there is no lane "${headLane}" to propose`);
  if (!hname && headLane === baseLane) throw new HttpError(400, "pick a lane other than the one you're merging into");
  if (hname) await fetchInto(c, headTarget, c.target, head);
  const r2 = hname ? await open(c) : r;
  if ((await ancestorsOf(r2, baseTip)).has(head)) throw new HttpError(400, `nothing to propose: "${baseLane}" already contains every moment of that lane`);
  for (const x of await listCards(c)) {
    if (x.kind === 'pr' && x.state === 'open' && (x.headRepo ?? '') === hname && x.headLane === headLane && x.baseLane === baseLane) {
      throw new HttpError(409, `pull request #${x.n} already proposes this lane`);
    }
  }
  Object.assign(t, { headRepo: hname, headLane, baseLane, head });
}

// Is `id` the base project, or forked (through at most 8 forks) from it?
async function isForkOf(c, id, base) {
  for (let i = 0; i < 8 && id; i++) {
    if (id === base) return true;
    const d = await c.kv.get('meta:' + id);
    const up = d?.value?.forkOf;
    id = typeof up === 'string' ? await repoIdOf(c, up) : null;
  }
  return false;
}

// Each account may open only so many pull requests and issues a day, everywhere: they cost storage and attention.
async function countCreate(c, max = 60) {
  const key = `tl:${c.principal.name.toLowerCase()}:${Math.floor(Date.now() / 86_400_000)}`;
  for (let i = 0; i < 5; i++) {
    const cur = await c.kv.get(key);
    const n = (cur?.value?.n ?? 0) + 1;
    if (n > max) throw new HttpError(429, 'daily limit of new pull requests and issues reached for this account; try again tomorrow');
    try { await c.kv.put(key, { n }, { ifVersion: cur ? cur.version : null }); return; } catch (e) { if (!(e instanceof ConflictError)) throw e; }
  }
  throw new HttpError(429, 'busy, try again');
}

export async function create(c) {
  const p = user(c);
  const r = await open(c);
  noArchive(r);
  const b = ci(await c.json(128 << 10));
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const body = typeof b.body === 'string' ? b.body : '';
  if (b.kind !== 'pr' && b.kind !== 'issue') throw new HttpError(400, 'kind must be pr or issue');
  if (!title || title.length > 200 || bytes(body) > 20000) throw new HttpError(400, 'a title is required (max 200 characters); the description can be up to 20,000');
  const t = { n: 0, kind: b.kind, title, body, summary: '', author: p.name, state: 'open', labels: canWrite(c) ? cleanLabels(b.labels) : [], created: 0, updated: 0, events: [] };
  if (b.kind === 'pr') {
    for (const k of ['headRepo', 'headLane', 'baseLane']) if (b[k] !== undefined && typeof b[k] !== 'string') throw new HttpError(400, `${k} must be text`);
    if (!b.headLane) throw new HttpError(400, 'pick the lane to propose');
    await preparePR(c, r, t, b.headRepo ?? '', b.headLane, b.baseLane ?? '');
  }
  await countCreate(c);
  await newThread(c, t);
  return new Response(JSON.stringify({ n: t.n }), { status: 201, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

// The proposed lane may have moved on: record it, so the pull request always shows the newest work.
async function syncHead(c, t) {
  if (t.kind !== 'pr' || t.state !== 'open') return t;
  let hr, headTarget = c.target;
  if (t.headRepo) {
    headTarget = await openFork(c, t.headRepo, { anyone: true });
    if (!headTarget) return t;
  }
  hr = await open({ ...c, target: headTarget });
  const tip = hr.refs.lanes[t.headLane];
  if (!tip || tip === t.head) return t;
  let line = '';
  try { line = first((await hr.commit(tip)).msg); } catch { return t; }
  if (t.headRepo) { try { await fetchInto(c, headTarget, c.target, tip); } catch { return t; } }
  return updateThread(c, t.n, (x) => {
    if (x.head === tip) return false;
    x.head = tip;
    addEvent(x, { kind: 'push', head: tip, body: line });
  });
}

async function statusOf(c, r, t) {
  const st = { ahead: [], behind: 0, fast: false, conflicts: [], mergeable: false, rebaseNote: '', baseGone: false };
  let baseTip = r.refs.lanes[t.baseLane];
  if (t.state === 'merged' && t.baseTip) baseTip = t.baseTip;
  if (!baseTip) { st.baseGone = true; return st; }
  const anc = await ancestorsOf(r, baseTip);
  for (const { h, c: cm } of await history(r, t.head, 300)) if (!anc.has(h)) st.ahead.push(toItem(h, cm));
  const headAnc = await ancestorsOf(r, t.head);
  st.behind = countMissing(anc, headAnc);
  if (t.state !== 'open') return st;
  st.fast = headAnc.has(baseTip);
  const dry = async (how) => mergeInto(c, c.target, r, createWriter(c, c.target), t.baseLane, t.head, how, '', '', true);
  try { const res = await dry('join'); st.mergeable = !res.conflicts?.length; st.conflicts = res.conflicts ?? []; } catch (e) { if (!(e instanceof HttpError)) throw e; }
  try {
    const res = await dry('rebase');
    if (res.conflicts?.length) st.rebaseNote = 'these files conflict when the moments are replayed one by one: ' + res.conflicts.join(', ');
  } catch (e) { if (!(e instanceof HttpError)) throw e; st.rebaseNote = e.message; }
  return st;
}

export async function get(c) {
  let t = await getThread(c, num(c));
  let r = await open(c);
  const out = { thread: t, canEdit: !!canEditThread(c, t), canMerge: canWrite(c) && r.meta.archived !== true };
  if (t.kind === 'pr') {
    t = await syncHead(c, t);
    r = await open(c);
    out.thread = t;
    out.status = await statusOf(c, r, t);
  }
  return out;
}

export async function diff(c) {
  let t = await getThread(c, num(c));
  if (t.kind !== 'pr') throw new HttpError(400, 'only pull requests have a diff');
  t = await syncHead(c, t);
  const r = await open(c);
  const baseTip = t.baseTip || r.refs.lanes[t.baseLane];
  let bf = new Map();
  if (baseTip) {
    const mb = await mergeBase(r, baseTip, t.head);
    if (mb) bf = await flatten(r, (await r.commit(mb)).tree);
  }
  const hf = await flatten(r, (await r.commit(t.head)).tree);
  return { files: await compareFlats(r, bf, hf), head: t.head };
}

// ---- conversation ----
export async function comment(c) {
  const p = user(c);
  const t = await getThread(c, num(c));
  noArchive(await open(c));
  const body = String(ci(await c.json(64 << 10)).body ?? '').trim();
  if (!body || bytes(body) > 20000) throw new HttpError(400, 'write something (up to 20,000 characters)');
  return updateThread(c, t.n, (x) => { addEvent(x, { kind: 'comment', author: p.name, body }); });
}

export async function review(c) {
  const p = user(c);
  const t = await getThread(c, num(c));
  if (t.kind !== 'pr') throw new HttpError(400, 'only pull requests can be reviewed');
  noArchive(await open(c));
  const b = ci(await c.json(512 << 10));
  const verdict = b.verdict || 'comment';
  if (!['comment', 'approve', 'changes'].includes(verdict)) throw new HttpError(400, 'verdict must be comment, approve or changes');
  if (verdict !== 'comment' && !canWrite(c)) throw new HttpError(403, 'you need write access to approve or ask for changes');
  const body = String(b.body ?? '').trim();
  const comments = Array.isArray(b.comments) ? b.comments : [];
  if (comments.length > 200 || bytes(body) > 20000 || (!body && !comments.length && verdict === 'comment')) throw new HttpError(400, 'a review needs a note or at least one line comment (at most 200)');
  const lines = comments.map((lc, i) => {
    const x = ci(lc ?? {});
    let path = '';
    try { path = cleanPath(x.path); } catch { /* reported below */ }
    const text = String(x.text ?? '').trim();
    if (!path || !Number.isInteger(x.line) || x.line < 1 || x.line > 1_000_000 || !text || bytes(text) > 4000) throw new HttpError(400, `line comment ${i + 1} needs a file, a line number and some text`);
    return { path, line: x.line, text };
  });
  return updateThread(c, t.n, (x) => { addEvent(x, { kind: 'review', author: p.name, body, verdict, ...(lines.length ? { comments: lines } : {}), head: x.head }); });
}

export async function edit(c) {
  const p = user(c);
  const t = await getThread(c, num(c));
  if (!canEditThread(c, t)) throw new HttpError(403, 'only the author or someone with write access can change this');
  noArchive(await open(c));
  const b = ci(await c.json(128 << 10));
  const has = (k) => b[k] !== undefined && b[k] !== null;
  return updateThread(c, t.n, (x) => {
    if (has('title')) {
      const v = String(b.title).trim();
      if (!v || v.length > 200) throw new HttpError(400, 'the title is required (max 200 characters)');
      x.title = v;
    }
    if (has('body')) { if (typeof b.body !== 'string' || bytes(b.body) > 20000) throw new HttpError(400, 'the description is too long'); x.body = b.body; }
    if (has('summary')) {
      if (typeof b.summary !== 'string' || bytes(b.summary) > 2000) throw new HttpError(400, 'the summary is too long (max 2,000 characters)');
      Object.assign(x, { summary: b.summary.trim(), summaryBy: p.name, summaryAt: now() });
    }
    if (has('labels')) {
      if (!canWrite(c)) throw new HttpError(400, 'only people with write access can change labels');
      x.labels = cleanLabels(b.labels);
    }
    if (has('state') && b.state !== x.state) {
      if (x.state === 'merged') throw new HttpError(400, "a merged pull request can't be reopened");
      if (b.state !== 'open' && b.state !== 'closed') throw new HttpError(400, 'state must be open or closed');
      x.state = b.state;
      addEvent(x, { kind: 'state', author: p.name, body: x.state });
    }
  });
}

// ---- merging ----
const mergeMessage = (t, how, msg) => {
  msg = String(msg ?? '').trim();
  if (msg) return msg;
  return how === 'squash' ? `${t.title} (#${t.n})` : `Merge #${t.n}: ${t.title}`;
};

async function recordMerge(c, t, how, before, id) {
  const p = c.principal.name;
  return updateThread(c, t.n, (x) => {
    Object.assign(x, { state: 'merged', mergeHow: how, mergedBy: p, mergedAt: now(), mergedId: id, baseTip: before });
    addEvent(x, { kind: 'state', author: p, body: 'merged', head: id });
  });
}

// The pull requests that proposed this lane (into this base) are merged now that its moments are in.
export async function settlePRs(c, lane, into, how, by, before, after) {
  for (const card of await listCards(c)) {
    if (card.kind !== 'pr' || card.state !== 'open' || card.headRepo || card.headLane !== lane || card.baseLane !== into) continue;
    await updateThread(c, card.n, (x) => {
      if (x.state !== 'open') return false;
      Object.assign(x, { state: 'merged', mergeHow: how, mergedBy: by, mergedAt: now(), mergedId: after, ...(before !== ZERO ? { baseTip: before } : {}) });
      addEvent(x, { kind: 'state', author: by, body: 'merged', head: after });
    }).catch(() => {});
  }
}

async function openPR(c, level = 'merge') {
  user(c);
  const t = await getThread(c, num(c));
  if (t.kind !== 'pr' || t.state !== 'open') throw new HttpError(400, level === 'conflicts' ? 'only an open pull request has conflicts to settle' : 'only an open pull request can be merged');
  noArchive(await open(c));
  return syncHead(c, t);
}

export async function merge(c) {
  const t = await openPR(c);
  const b = ci(await c.json(8192));
  const how = b.how || 'join';
  if (!['join', 'squash', 'rebase'].includes(how)) throw new HttpError(400, 'how must be join, squash or rebase');
  const r = await open(c);
  const before = r.refs.lanes[t.baseLane] ?? ZERO;
  const res = await mergeInto(c, c.target, r, createWriter(c, c.target), t.baseLane, t.head, how, c.principal.name, mergeMessage(t, how, b.message));
  if (res.conflicts?.length) {
    throw new HttpError(409, `can't merge yet: these files conflict with ${t.baseLane} (${[...res.conflicts].sort().join(', ')}). Bring ${t.baseLane} into your lane, fix them and push again.`);
  }
  return recordMerge(c, t, how, before, res.id);
}

export async function conflicts(c) {
  const t = await openPR(c, 'conflicts');
  const r = await open(c);
  const { tip, files } = await conflictsOf(r, createWriter(c, c.target), t.baseLane, t.head);
  return { n: t.n, title: t.title, tip, head: t.head, base: t.baseLane, lane: t.headLane, oursLabel: t.baseLane, theirsLabel: 'this lane', files };
}

export async function resolve(c) {
  const t = await openPR(c);
  const b = ci(await c.json(c.config.maxBody));
  const how = b.how || 'join';
  if (how !== 'join' && how !== 'squash') throw new HttpError(400, 'how must be join or squash');
  const r = await open(c);
  const before = r.refs.lanes[t.baseLane] ?? ZERO;
  if (b.tip !== before || b.head !== t.head) throw new HttpError(409, `${t.baseLane} or the proposed lane changed while you were resolving. Reload to see the newest conflicts; nothing was merged.`);
  const fix = b.files && typeof b.files === 'object' && !Array.isArray(b.files) ? Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, ci(v ?? {})])) : {};
  const res = await mergeInto(c, c.target, r, createWriter(c, c.target), t.baseLane, t.head, how, c.principal.name, mergeMessage(t, how, b.message), false, fix);
  if (res.conflicts?.length) throw new HttpError(409, `still in conflict: ${[...res.conflicts].sort().join(', ')}`);
  return recordMerge(c, t, how, before, res.id);
}

// ---- everything waiting on you, across projects ----
export async function work(c) {
  const mine = [], review = [];
  const me = c.principal?.name;
  let seen = 0;
  for (const name of await c.flat.names()) {
    if (seen >= 150) break;
    const id = await c.flat.idOf(name);
    const path = id ? await c.nodes.pathOfId(id) : null;
    if (!path) continue;
    let t;
    try { t = await c.nodes.resolve(c.principal, path); } catch { continue; }
    if (t.node.kind !== 'repo') continue;
    seen++;
    const write = (LEVELS[t.level] ?? 0) >= LEVELS.write;
    for (const card of await listCards(c, id)) {
      if (card.state !== 'open') continue;
      const tc = { ...card, repo: name };
      if (me && card.author === me) mine.push(tc);
      else if (write && card.kind === 'pr') review.push(tc);
    }
  }
  const byNew = (l) => l.sort((a, b) => b.updated - a.updated).slice(0, 30);
  return { mine: byNew(mine), review: byNew(review) };
}
