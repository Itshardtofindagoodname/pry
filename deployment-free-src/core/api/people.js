// A person's page: what they say about themselves, and the graph of their work. Same JSON as internal/hub/profile.go.
//
//   profile:<lower name>   {display, bio, location, website, stack, setup, aliases}
//   act:<repoId>           {sig, items:[[id, author, email, time, firstLine]...], langs:{Lang: bytes}}
//                          the newest moments of a project (merges left out), rebuilt only when its lanes or marks moved
import { createHash } from 'node:crypto';
import { HttpError } from '../errors.js';
import { getRefs } from '../refs.js';
import { NotFound } from '../objects.js';
import { open, defaultTip, flatten } from './browse.js';
import { listCards } from './threads.js';
import { THEME_KEYS, SURFACE_KEYS, themeAllowed } from '../../../web-src/src/themes.js'; // one list of themes for the app and the server

const MAX_MOMENTS = 2000, BUDGET_MS = 6000, MAX_REPOS = 150;
const lc = (s) => String(s).toLowerCase();
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const LANG = { '.go': 'Go', '.js': 'JavaScript', '.mjs': 'JavaScript', '.jsx': 'JavaScript', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.py': 'Python', '.rs': 'Rust',
  '.java': 'Java', '.kt': 'Kotlin', '.swift': 'Swift', '.c': 'C', '.h': 'C', '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++', '.cs': 'C#', '.rb': 'Ruby', '.php': 'PHP', '.sh': 'Shell',
  '.ps1': 'PowerShell', '.lua': 'Lua', '.dart': 'Dart', '.scala': 'Scala', '.ex': 'Elixir', '.exs': 'Elixir', '.hs': 'Haskell', '.sql': 'SQL', '.html': 'HTML', '.css': 'CSS',
  '.scss': 'CSS', '.vue': 'Vue', '.svelte': 'Svelte', '.zig': 'Zig', '.r': 'R', '.jl': 'Julia', '.tf': 'Terraform' };

const EMPTY = { display: '', bio: '', location: '', website: '', stack: [], setup: [], aliases: [], theme: '', surface: '' };

async function userDoc(c, name) {
  if (typeof name !== 'string' || name.length > 64) return null;
  const d = await c.kv.get('user:' + lc(name));
  return d && d.value && typeof d.value.name === 'string' ? d.value : null;
}

const list = (v, max, each) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter((x) => x && x.length <= each).slice(0, max);

// Port of Profile.clean.
function cleanProfile(b, owner) {
  const t = (k) => { const v = b[k] ?? ''; if (typeof v !== 'string') throw new HttpError(400, `${k} must be text`); return v.trim(); };
  const p = { display: t('display'), bio: t('bio'), location: t('location'), website: t('website') };
  if (bytes(p.display) > 60 || bytes(p.bio) > 500 || bytes(p.location) > 80 || bytes(p.website) > 200) throw new HttpError(400, 'a field is too long (name 60, about 500, location 80, website 200)');
  const w = p.website.toLowerCase();
  if (p.website && !w.startsWith('https://') && !w.startsWith('http://')) throw new HttpError(400, 'website must start with http:// or https://');
  p.theme = t('theme'); p.surface = t('surface');
  if ((p.theme && !THEME_KEYS.includes(p.theme)) || (p.surface && !SURFACE_KEYS.includes(p.surface))) throw new HttpError(400, 'unknown theme or surface');
  if (p.theme && !themeAllowed(p.theme, owner)) throw new HttpError(403, 'that theme is private to its owner');
  p.stack = list(b.stack, 40, 30);
  p.aliases = list(b.aliases, 10, 80);
  p.setup = (Array.isArray(b.setup) ? b.setup : []).filter((x) => x && typeof x.label === 'string' && typeof x.value === 'string')
    .map((x) => ({ label: x.label.trim(), value: x.value.trim() })).filter((x) => x.label && x.value && x.label.length <= 30 && x.value.length <= 120).slice(0, 20);
  return p;
}

// A signed-in visitor may open anyone's page; a visitor who is not signed in only a person whose account is public.
async function visible(c, name) {
  const u = await userDoc(c, name);
  const open = u && (await c.nodes.getChain(u.name).catch(() => null))?.[0]?.visibility === 'public';
  if (!u || (!c.principal && !open)) throw new HttpError(404, `no person named "${name}"`);
  return u;
}

// For the public page (/u/name): the person, if their account is public.
export async function publicPerson(c, name) {
  try {
    const u = await visible({ ...c, principal: null }, name);
    const p = (await c.kv.get('profile:' + lc(u.name)))?.value;
    return { name: u.name, profile: { ...EMPTY, ...(p && typeof p === 'object' ? p : {}), aliases: [] } };
  } catch (e) { if (e instanceof HttpError) return null; throw e; }
}
export const hasProfile = (p) => !!(p.display || p.bio || p.location || p.website || p.stack.length || p.setup.length);

export async function user(c) {
  const name = c.params.user;
  const u = await visible(c, name);
  const stored = (await c.kv.get('profile:' + lc(u.name)))?.value;
  const me = c.principal;
  const self = !!me && !me.deployer && lc(me.name) === lc(u.name);
  return {
    name: u.name, role: 'member', joined: Math.floor((u.created || 0) / 1000),
    profile: { ...EMPTY, ...(stored && typeof stored === 'object' ? stored : {}), ...(self ? {} : { aliases: [] }) }, // the names you save under are for you only
    canEdit: self,
  };
}

export async function setProfile(c) {
  const u = await userDoc(c, c.params.user);
  if (!u) throw new HttpError(404, `no person named "${c.params.user}"`);
  if (c.principal.deployer || lc(c.principal.name) !== lc(u.name)) throw new HttpError(403, 'you can only edit your own profile');
  const p = cleanProfile(await c.json(64 * 1024), u.name);
  await c.kv.put('profile:' + lc(u.name), p);
  return p;
}

// ---- what a project contributes ----

// The project's newest moments, from the cache when its lanes and marks have not moved since.
async function momentsOf(c, id) {
  const refs = await getRefs(c.kv, id);
  const tips = [...Object.entries(refs.lanes).map(([n, h]) => 'l' + n + '=' + h), ...Object.entries(refs.marks).map(([n, h]) => 'm' + n + '=' + h)].sort();
  const sig = createHash('sha256').update(tips.join('\n')).digest('hex').slice(0, 24);
  const cached = (await c.kv.get('act:' + id))?.value;
  if (cached && cached.sig === sig) return cached;
  const r = await open({ ...c, target: { repoId: id } });
  const seen = new Set(), front = [];
  const push = async (h) => {
    if (seen.has(h)) return;
    seen.add(h);
    try { front.push({ h, cm: await r.commit(h) }); } catch (e) { if (!(e instanceof NotFound)) throw e; }
  };
  for (const h of new Set([...Object.values(refs.lanes), ...Object.values(refs.marks)])) await push(h);
  const items = [];
  while (front.length && items.length < MAX_MOMENTS) {
    let bi = 0;
    for (let i = 1; i < front.length; i++) if (front[i].cm.time > front[bi].cm.time) bi = i;
    const { h, cm } = front.splice(bi, 1)[0];
    if (cm.parents.length <= 1) items.push([h, cm.author, cm.email, cm.time, cm.msg.split('\n', 1)[0].slice(0, 100)]);
    for (const p of cm.parents) await push(p);
  }
  const langs = {};
  const tip = defaultTip(r);
  if (tip) {
    try {
      for (const [p, e] of await flatten(r, (await r.commit(tip)).tree)) {
        const l = LANG[lc(p.slice(p.lastIndexOf('.')))];
        if (l && p.includes('.')) langs[l] = (langs[l] ?? 0) + e.s;
      }
    } catch (e) { if (!(e instanceof HttpError) && !(e instanceof NotFound)) throw e; }
  }
  const doc = { sig, items, langs };
  await c.kv.put('act:' + id, doc).catch(() => {});
  return doc;
}

const DAY = 86_400_000;

export async function activity(c) {
  const name = c.params.user;
  const u = await visible(c, name);
  const tz = Math.max(-14 * 60, Math.min(14 * 60, Number.parseInt(c.url.searchParams.get('tz') ?? '0', 10) || 0)); // minutes behind UTC, like getTimezoneOffset()
  const profile = (await c.kv.get('profile:' + lc(u.name)))?.value;
  const mine = new Set([lc(u.name), ...(Array.isArray(profile?.aliases) ? profile.aliases.map(lc) : [])]);

  // days follow the viewer's clock: shift the time, then read it as UTC
  const shifted = (sec) => new Date((sec - tz * 60) * 1000);
  const dayKey = (d) => d.toISOString().slice(0, 10);
  const nowD = shifted(Math.floor(Date.now() / 1000));
  const today = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), nowD.getUTCDate());
  const yearAgo = Date.UTC(nowD.getUTCFullYear() - 1, nowD.getUTCMonth(), nowD.getUTCDate() + 1);
  const winStart = today - 7 * 53 * DAY;

  const a = { today: dayKey(new Date(today)), days: {}, total: 0, year: 0, activeDays: 0, current: 0, longest: 0, busiestDay: '', busiestN: 0, first: 0,
    hours: Array.from({ length: 7 }, () => Array(24).fill(0)), months: [], repos: [], recent: [], langs: [], work: { prs: 0, merged: 0, issues: 0, reviews: 0, comments: 0 } };
  const all = {}, months = {}, counted = new Set(), recent = [];

  // the projects the viewer may read, originals before forks so a moment is credited to where it came from
  const found = [];
  for (const addr of (await c.flat.names()).slice(0, MAX_REPOS)) {
    const id = addr.includes('/') ? await c.flat.idOf(addr) : null;
    const path = id ? await c.nodes.pathOfId(id) : null;
    if (!path) continue;
    try { const t = await c.nodes.resolve(c.principal, path); if (t.node.kind === 'repo') found.push({ addr, id, fork: !!(await c.kv.get('meta:' + id))?.value?.forkOf }); } catch { /* not theirs to see */ }
  }
  found.sort((x, y) => (x.fork === y.fork ? (x.addr < y.addr ? -1 : 1) : x.fork ? 1 : -1));

  const t0 = Date.now();
  const langs = {};
  let langWeight = 0;
  for (const { addr, id } of found) {
    let doc = null;
    const cached = (await c.kv.get('act:' + id))?.value;
    if (Date.now() - t0 < BUDGET_MS) doc = await momentsOf(c, id).catch((e) => { if (e instanceof HttpError) return cached ?? null; throw e; });
    else doc = cached ?? null; // out of time: use what was worked out last time, the next visit finishes the rest
    const ra = { name: addr, moments: 0, year: 0, share: 0, last: 0 };
    let total = 0;
    for (const [h, author, email, time, msg] of doc?.items ?? []) {
      total++;
      if (counted.has(h) || !(mine.has(lc(author)) || (email && mine.has(lc(email))))) continue;
      counted.add(h);
      const t = shifted(time);
      all[dayKey(t)] = (all[dayKey(t)] ?? 0) + 1;
      ra.moments++;
      ra.last = Math.max(ra.last, time);
      if (!a.first || time < a.first) a.first = time;
      if (t.getTime() >= yearAgo) {
        ra.year++; a.year++;
        a.hours[(t.getUTCDay() + 6) % 7][t.getUTCHours()]++;
        const mk = t.toISOString().slice(0, 7);
        months[mk] = (months[mk] ?? 0) + 1;
      }
      recent.push({ repo: addr, id: h, msg, time });
    }
    if (ra.moments > 0) {
      if (total > 0) ra.share = Math.floor((ra.moments * 100) / total);
      a.repos.push(ra);
      a.total += ra.moments;
      if (a.repos.length <= 12 && doc?.langs) {
        const w = ra.moments / Math.max(total, 1);
        for (const [l, n] of Object.entries(doc.langs)) { langs[l] = (langs[l] ?? 0) + w * n; langWeight += w * n; }
      }
    }
    for (const card of await listCards(c, id)) {
      if (card.author === u.name) { if (card.kind === 'issue') a.work.issues++; else { a.work.prs++; if (card.state === 'merged') a.work.merged++; } }
    }
  }

  for (let d = winStart; d <= today; d += DAY) { const n = all[dayKey(new Date(d))]; if (n > 0) a.days[dayKey(new Date(d))] = n; }
  for (let d = yearAgo; d <= today; d += DAY) {
    const k = dayKey(new Date(d)), n = all[k];
    if (n > 0) { a.activeDays++; if (n > a.busiestN) { a.busiestN = n; a.busiestDay = k; } }
  }
  let run = 0, prev = null;
  for (const k of Object.keys(all).sort()) {
    const d = Date.parse(k + 'T00:00:00Z');
    run = prev !== null && d - prev < 36 * 3600_000 ? run + 1 : 1;
    prev = d;
    a.longest = Math.max(a.longest, run);
  }
  let d = today;
  if (!all[dayKey(new Date(d))]) d -= DAY; // today with nothing yet does not break a streak
  for (; all[dayKey(new Date(d))] > 0; d -= DAY) a.current++;
  for (let i = 11; i >= 0; i--) {
    const m = new Date(Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
    a.months.push({ m, n: months[m] ?? 0 });
  }
  a.repos.sort((x, y) => y.year - x.year || y.moments - x.moments);
  a.repos = a.repos.slice(0, 12);
  a.recent = recent.sort((x, y) => y.time - x.time).slice(0, 15);
  a.langs = Object.entries(langs).map(([name, n]) => ({ name, pct: Math.floor((n / langWeight) * 1000) / 10 })).sort((x, y) => y.pct - x.pct).slice(0, 8);
  return a;
}
