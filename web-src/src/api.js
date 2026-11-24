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
export async function api(path, { method = 'GET', body, quiet } = {}) {
  if (method === 'GET' && early.has(path)) { const got = await early.get(path); early.delete(path); if (got !== undefined) return got; }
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

export async function loadMe() {
  const [me, ping] = await Promise.all([api('/me', { quiet: true }), fetch('/api/ping').then(r => r.json()).catch(() => null)]);
  S.mode = me.mode; S.user = me.user; S.org = me.org; S.space = me.space || null; S.ready = true;
  if (ping) { S.free = ping.free === 1; S.signup = !!ping.signup; S.folders = S.free || ping.folders === 1; S.features = ping.features || []; }
  else { S.free = false; S.folders = false; S.features = []; }
  return me;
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
