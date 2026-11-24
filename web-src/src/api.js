import { toast } from './ui.js';

export const S = { space: null, mode: 'local', user: null, org: {}, ready: false, free: false, folders: false, signup: false, features: [] };

export class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

// A page can start its main request while the app is still starting; the first api() call for that path takes the answer.
// A failed prefetch is forgotten, so the real call asks again and reports the error itself.
const early = new Map();
export function prefetch(path) {
  if (!early.has(path)) early.set(path, fetch('/api' + path, { credentials: 'same-origin', headers: { 'X-Pry': '1' } }).then(r => (r.ok ? r.json() : undefined)).catch(() => undefined));
}

// A read that fails because the server or the storage behind it hiccupped (no answer, 429, 5xx) is asked again, quietly, a
// couple of times before anything is shown. Writes are never repeated: the person decides that.
async function net(path, { method = 'GET', body, quiet } = {}) {
  let res;
  for (let attempt = 0; ; attempt++) {
    const last = method !== 'GET' || attempt >= 3;
    try {
      res = await fetch('/api' + path, {
        method, credentials: 'same-origin',
        headers: { 'X-Pry': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (last) throw new ApiError(0, 'Cannot reach the pry server. Is it still running?');
      await wait(300 * 2 ** attempt);
      continue;
    }
    if ((res.status >= 500 || res.status === 429) && !last) { await wait(300 * 2 ** attempt); continue; }
    break;
  }
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = (data && data.error) || res.statusText || 'Request failed';
    if (res.status === 401 && S.mode === 'org' && !quiet) location.hash = '#/login';
    throw Object.assign(new ApiError(res.status, msg), { data });
  }
  return data;
}

// Stale-while-revalidate for the lists people open first (projects, profiles, folders): the last answer is kept in this browser
// and drawn at once, the server is asked again in the background, and if the answer changed the page quietly redraws
// ("pry:refresh"). Entries belong to the signed-in person, expire after a day, and are all dropped on sign-out or any write.
// Project pages (/r/...) are never cached: they must show what was just pushed.
const SWR = /^\/(repos|users\/|folders|explore|shared|roots)/, DAY = 864e5, PRE = 'pry-c:';
const ck = (path) => PRE + (S.user?.name || '~') + ':' + path;
const getC = (k) => { try { const e = JSON.parse(localStorage.getItem(k) || 'null'); return e && Date.now() - e.t < DAY ? e : null; } catch { return null; } };
const putC = (k, d) => { try { const s = JSON.stringify(d); if (s.length < 2e5) localStorage.setItem(k, JSON.stringify({ t: Date.now(), s })); } catch { clearCache(); } };
export function clearCache() { try { for (const k of Object.keys(localStorage)) if (k.startsWith(PRE)) localStorage.removeItem(k); } catch { /* storage blocked */ } }
const refreshing = new Set();
function revalidate(path, k, was, opts) {
  if (refreshing.has(k)) return;
  refreshing.add(k);
  (early.has(path) ? Promise.resolve(early.get(path)).then((d) => { early.delete(path); return d !== undefined ? d : net(path, opts); }) : net(path, opts))
    .then((d) => { putC(k, d); if (JSON.stringify(d) !== was) window.dispatchEvent(new Event('pry:refresh')); })
    .catch((e) => { if (e.status === 401 || e.status === 404) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } } })
    .finally(() => refreshing.delete(k));
}

export async function api(path, opts = {}) {
  const { method = 'GET' } = opts;
  if (method !== 'GET') { const d = await net(path, opts); clearCache(); return d; }
  const k = SWR.test(path) ? ck(path) : null;
  const hit = k && getC(k);
  if (hit) { revalidate(path, k, hit.s, opts); return JSON.parse(hit.s); }
  if (early.has(path)) { const got = await early.get(path); early.delete(path); if (got !== undefined) { if (k) putC(k, got); return got; } }
  const d = await net(path, opts);
  if (k) putC(k, d);
  return d;
}

// The person and the server's abilities. At start-up the last answer is used at once and checked in the background;
// a changed answer (signed in elsewhere, signed out) redraws the page. Every other call asks the server and waits.
const apply = (me, ping) => {
  S.mode = me.mode; S.user = me.user; S.org = me.org; S.space = me.space || null; S.ready = true;
  if (ping) { S.free = ping.free === 1; S.signup = !!ping.signup; S.folders = S.free || ping.folders === 1; S.features = ping.features || []; }
  else { S.free = false; S.folders = false; S.features = []; }
};
export async function loadMe({ cached } = {}) {
  const ask = Promise.all([api('/me', { quiet: true }), fetch('/api/ping').then(r => r.json()).catch(() => null)]);
  let kept = null;
  try { kept = cached ? JSON.parse(localStorage.getItem(PRE + 'me') || 'null') : null; } catch { /* storage blocked */ }
  const save = (got) => { try { localStorage.setItem(PRE + 'me', JSON.stringify({ me: got[0], ping: got[1] })); } catch { /* storage blocked */ } };
  if (kept && kept.me) {
    apply(kept.me, kept.ping);
    ask.then((got) => {
      save(got);
      if (JSON.stringify(got) !== JSON.stringify([kept.me, kept.ping])) { apply(got[0], got[1]); window.dispatchEvent(new Event('pry:me')); window.dispatchEvent(new Event('pry:refresh')); }
    }).catch(() => {});
    return kept.me;
  }
  const got = await ask;
  save(got); apply(got[0], got[1]);
  return got[0];
}

// hash routing: #/seg/seg?key=value
// A deployment tells us what it can do so far; the local and organization servers can do everything.
export const has = (f) => !S.free || S.features.includes(f);

export function href(path, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') q.set(k, v);
  const qs = q.toString();
  return '#' + path + (qs ? '?' + qs : '');
}
export function go(path, params) { location.hash = href(path, params); }

export function parseHash() {
  const raw = location.hash.slice(1) || '/';
  const [p, qs] = raw.split('?');
  return { segs: p.split('/').filter(Boolean).map(decodeURIComponent), q: new URLSearchParams(qs || '') };
}

export async function guard(fn) {
  try { return await fn(); } catch (e) { toast(e.message || String(e), true); return undefined; }
}
