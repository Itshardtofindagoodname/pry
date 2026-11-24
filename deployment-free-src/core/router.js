// HTTP entry point: createHandler({kv, blobs, config}) -> async (Request, {ip}) -> Response. Web APIs only.
// Every route lives in ROUTES and the router dispatches only from that table, so a route cannot exist without an
// entry (the permission matrix test enumerates it). 'level' routes are gated HERE, before any handler runs:
// invisible, missing, malformed and trashed targets all get the same NOT_FOUND response.
import { createAccounts, AccountError } from './accounts.js';
import { createNodes } from './nodes.js';
import { createFlat } from './flat.js';
import { createObjectStore } from './objects.js';
import { HttpError } from './errors.js';
import { NameError } from './names.js';
import { WireError } from './wire.js';
import { ConflictError, cachedKV } from './kv.js';
import { LEVELS } from './access.js';
import { json } from './api/json.js';
import * as auth from './api/auth.js';
import * as nodeApi from './api/nodes.js';
import * as sync from './api/sync.js';
import * as browse from './api/browse.js';
import * as feat from './api/features.js';
import * as threads from './api/threads.js';
import * as forks from './api/forks.js';
import * as people from './api/people.js';
import { seoRoute } from './seo.js';

export const MAX_JSON = 64 * 1024;
const MAX_PATH = 2048;
const NOT_FOUND = 'not found';
const lc = (s) => String(s).toLowerCase();

const R = (method, pattern, authKind, handler, min) => Object.freeze({ method, pattern, auth: authKind, ...(min ? { min } : {}), handler });

// A project is /api/r/<owner>/<name>/<verb>; the older /api/r/<folder path>/-/<verb> form still reaches a repo by its place in the folder tree.
const REPO_VERBS = [
  ['GET', 'refs', 'read', sync.refs],
  ['POST', 'missing', 'write', sync.missing],
  ['POST', 'put', 'write', sync.put],
  ['POST', 'get', 'read', sync.get],
  ['POST', 'ref', 'write', sync.ref],
  ['GET', 'meta', 'read', sync.getMeta],
  ['PUT', 'meta', 'admin', sync.setMeta],
  ['GET', 'info', 'read', browse.info],
  ['GET', 'about', 'read', browse.about],
  ['GET', 'tree', 'read', browse.tree],
  ['GET', 'file', 'read', browse.file],
  ['GET', 'log', 'read', browse.log],
  ['GET', 'moment/:id', 'read', browse.moment],
  ['PUT', 'pin', 'admin', nodeApi.pin],
  ['GET', 'compare', 'read', feat.compare],
  ['GET', 'search', 'read', feat.search],
  ['GET', 'blame', 'read', feat.blame],
  ['GET', 'contains', 'read', feat.contains],
  ['GET', 'archive', 'read', feat.archive],
  ['GET', 'lanes', 'read', feat.lanes],
  ['POST', 'lanes', 'write', feat.lanesBulk],
  ['POST', 'refs/edit', 'write', feat.refEdit],
  ['POST', 'commit', 'write', feat.commit],
  ['POST', 'diff', 'read', feat.textDiff],
  ['POST', 'squeeze', 'admin', feat.squeeze],
  ['GET', 'threads', 'read', threads.list],
  ['POST', 'threads', 'read', threads.create],
  ['GET', 'threads/:n', 'read', threads.get],
  ['PATCH', 'threads/:n', 'read', threads.edit],
  ['GET', 'threads/:n/diff', 'read', threads.diff],
  ['POST', 'threads/:n/comment', 'read', threads.comment],
  ['POST', 'threads/:n/review', 'read', threads.review],
  ['POST', 'threads/:n/merge', 'write', threads.merge],
  ['GET', 'threads/:n/conflicts', 'write', threads.conflicts],
  ['POST', 'threads/:n/resolve', 'write', threads.resolve],
  ['POST', 'fork', 'read', forks.fork],
  ['GET', 'forks', 'read', forks.forks],
  ['POST', 'sync', 'write', forks.sync],
];

export const ROUTES = Object.freeze([
  R('GET', '/api/ping', 'none', auth.ping),
  R('POST', '/api/signup', 'none', auth.signup),
  R('GET', '/api/me', 'none', auth.me),
  R('POST', '/api/login', 'none', auth.login),
  R('POST', '/api/logout', 'none', auth.logout),
  R('POST', '/api/users/:user/token', 'user', auth.rotate),
  R('PUT', '/api/admin/signup', 'deployer', auth.adminSignup),
  R('GET', '/api/admin/selftest', 'deployer', auth.adminSelftest),
  R('PUT', '/api/admin/users/:user/disabled', 'deployer', auth.adminDisabled),
  R('GET', '/api/roots', 'user', nodeApi.roots),
  R('GET', '/api/shared', 'user', nodeApi.shared),
  R('POST', '/api/folders', 'user', nodeApi.createFolder),
  R('POST', '/api/repos', 'user', nodeApi.createRepo),
  R('GET', '/api/repos', 'none', nodeApi.repos),
  R('GET', '/api/folders', 'user', nodeApi.folders),
  R('GET', '/api/explore', 'none', nodeApi.explore),
  R('GET', '/api/org', 'none', nodeApi.org),
  R('GET', '/api/work', 'user', threads.work),
  R('GET', '/api/users/:user', 'none', people.user),
  R('PUT', '/api/users/:user/profile', 'user', people.setProfile),
  R('GET', '/api/users/:user/activity', 'none', people.activity),
  R('DELETE', '/api/r/:owner/:name', 'level', nodeApi.removeRepo, 'admin'),
  R('GET', '/api/tree/*path', 'level', nodeApi.tree, 'read'),
  R('GET', '/api/node/*path', 'level', nodeApi.node, 'read'),
  R('PUT', '/api/node/*path/people', 'level', nodeApi.people, 'admin'),
  R('PUT', '/api/node/*path/visibility', 'level', nodeApi.visibility, 'admin'),
  R('POST', '/api/node/*path/move', 'level', nodeApi.move, 'admin'),
  R('DELETE', '/api/node/*path', 'level', nodeApi.remove, 'admin'),
  R('GET', '/api/trash', 'user', nodeApi.trash),
  R('POST', '/api/trash/:id/restore', 'user', nodeApi.restore),
  R('DELETE', '/api/trash/:id', 'user', nodeApi.purge),
  ...REPO_VERBS.flatMap(([m, verb, min, h]) => [R(m, `/api/r/:owner/:name/${verb}`, 'level', h, min), R(m, `/api/r/*repo/-/${verb}`, 'level', h, min)]),
]);

// ':x' = one segment, '*x' = one or more segments. Matched against the once-decoded path.
const COMPILED = ROUTES.map((r) => {
  const names = [];
  const src = r.pattern.split('/').map((p) => {
    if (p.startsWith(':')) { names.push(p.slice(1)); return '([^/]+)'; }
    if (p.startsWith('*')) { names.push(p.slice(1)); return '(.+)'; }
    return p.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  }).join('/');
  return { route: r, re: new RegExp('^' + src + '$'), names };
});

const notFound = () => json(404, { error: NOT_FOUND });

// Decode each segment exactly once; an encoded '/', '\' or NUL (or bad escape) is refused, never re-split.
function decodePath(raw) {
  if (raw.length > MAX_PATH) return null;
  const out = [];
  for (const s of raw.split('/')) {
    let d;
    try { d = decodeURIComponent(s); } catch { return null; }
    if (/[/\\\0]/.test(d)) return null;
    out.push(d);
  }
  return out.join('/');
}

function match(method, path) {
  for (const { route, re, names } of COMPILED) {
    if (route.method !== method) continue;
    const m = re.exec(path);
    if (m) return { route, params: Object.fromEntries(names.map((n, i) => [n, m[i + 1]])) };
  }
  return null;
}

function cookieToken(req) {
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === 'pry_token') {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

// Streams the body with a hard cap; aborts as soon as the cap is passed. Content-Length above the cap is refused unread.
export async function readBody(req, cap) {
  const tooBig = () => new HttpError(413, `request body too large (max ${cap} bytes)`);
  const cl = req.headers.get('content-length');
  if (cl !== null && (!/^\d{1,16}$/.test(cl.trim()) || Number(cl) > cap)) throw tooBig();
  if (!req.body) return new Uint8Array(0);
  const rd = req.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { rd.cancel().catch(() => {}); throw tooBig(); }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const v of parts) { out.set(v, p); p += v.byteLength; }
  return out;
}

export async function readJSON(req, cap = MAX_JSON) {
  const bytes = await readBody(req, cap);
  let v;
  try { v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new HttpError(400, 'bad request body: expected JSON'); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new HttpError(400, 'bad request body: expected a JSON object');
  return v;
}

function errorResponse(e) {
  const known = e instanceof HttpError || e instanceof NameError || e instanceof AccountError || e instanceof WireError;
  if (known && Number.isInteger(e.status) && e.status >= 400 && e.status <= 599) {
    return e.status === 404 && e.message === NOT_FOUND ? notFound() : json(e.status, { error: String(e.message) });
  }
  if (e instanceof ConflictError) return json(409, { error: 'busy, try again' });
  console.error('pry: unexpected error:', e); // for the host's own log; the caller gets the kind of error, never its message or stack
  return json(500, { error: 'server error', code: String(e?.name || 'Error').slice(0, 40) });
}

function secure(res, api) {
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'same-origin');
  if (api) { res.headers.set('Cache-Control', 'no-store'); res.headers.set('X-Robots-Tag', 'noindex, nofollow'); } // the data behind the app is never a search result
  return res;
}

export function createHandler({ kv: store, blobs, config = {} }) {
  const cfg = { name: 'pry', putsPerDay: 100, purgeEveryMs: 3_600_000, maxBody: 4194304, signupOpen: false, accountCapBytes: 500 * 2 ** 20, repoCapBytes: 200 * 2 ** 20, trashDays: 30, ...config };
  // Everything below is built for ONE request, on that request's cached view of the storage (see cachedKV).
  const app = (kv) => {
  const objects = createObjectStore({ kv, blobs });
  const flat = createFlat(kv);
  const nodes = createNodes(kv, {
    accountCapBytes: cfg.accountCapBytes, trashDays: cfg.trashDays,
    onPurge: async (ids) => { for (const id of ids) { try { await objects.deleteRepo(id); } catch { /* left behind, retried never: costs space only */ } await flat.releaseId(id); } },
  });
  const accounts = createAccounts(kv, { adminToken: cfg.adminToken, signupOpen: cfg.signupOpen === true, onSignup: (name) => nodes.ensureSpace(name) });

  // Serverless hosts have no timer, so expired trash is emptied (at most once an hour, claimed by compare-and-swap)
  // when someone creates an account, a folder or a project.
  async function maybePurge() {
    try {
      const cur = await kv.get('purge:last');
      const t = Date.now();
      if (cur && t - cur.value.t < cfg.purgeEveryMs) return;
      await kv.put('purge:last', { t }, { ifVersion: cur ? cur.version : null });
      await nodes.purgeExpired();
      await kv.sweep?.(); // adapters whose storage has no expiry clear old rate-limit counters here
    } catch { /* another request holds the claim, or storage hiccuped: the next one tries */ }
  }

  const ownerOfId = async (id) => {
    const p = await nodes.pathOfId(id);
    return p ? (await nodes.getChain(p))?.at(-1)?.owner ?? null : null;
  };

  // Gives a project its address when it is the owner's own and has none (pushed by an older version).
  async function healAlias(raw) {
    const chain = await nodes.getChain(raw).catch(() => null);
    const n = chain?.at(-1);
    if (!n || n.kind !== 'repo' || chain.length !== 2 || chain[0].space !== true || lc(n.owner) !== lc(raw.split('/')[0])) return;
    const addr = `${n.owner}/${n.name}`;
    try { await flat.claim(addr); await flat.set(addr, n.id); } catch { /* someone else got there first: fine */ }
  }

  // A project address ("owner/app") is turned into its place in the folder tree; anything else is already a folder path.
  async function toPath(raw) {
    if (typeof raw !== 'string' || raw.split('/').length !== 2) return raw;
    let id = await flat.idOf(raw);
    if (!id) { const [owner, name] = raw.split('/'); if (await flat.adopt(name, ownerOfId, owner)) id = await flat.idOf(raw); }
    if (!id) await healAlias(raw); // a project that is there but was never given its address
    if (!id) return raw;
    return (await nodes.pathOfId(id)) ?? '..'; // in the trash or unreachable: fail closed ('..' is never a valid path)
  }

  // The one access gate: resolve (which runs effectiveAccess) before anything reads or writes the target.
  async function gate(principal, path, min, { repo = false } = {}) {
    let t;
    try { t = await nodes.resolve(principal, path); } catch (e) {
      if (e instanceof NameError || e?.status === 404) throw new HttpError(404, NOT_FOUND);
      throw e;
    }
    if (repo && t.node.kind !== 'repo') throw new HttpError(404, NOT_FOUND);
    if (LEVELS[t.level] < LEVELS[min]) {
      // Anonymous callers only ever see public things, so 401 here leaks nothing.
      if (!principal) throw new HttpError(401, 'sign in first');
      throw new HttpError(403, `you need ${min} access`);
    }
    return t;
  }

  async function inner(req, ip) {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const changes = method !== 'GET' && method !== 'HEAD';
    if (!url.pathname.startsWith('/api/')) { // the app's own files are the host's job; only the pages search engines read come from here
      if (method !== 'GET' && method !== 'HEAD') return notFound();
      const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
      return (await seoRoute({ kv, objects, nodes, flat, url, shell: cfg.shell, siteName: String(cfg.name), origin: cfg.publicUrl || (local ? url.origin : 'https://' + url.host) })) ?? notFound();
    }
    if (changes && !req.headers.has('x-pry')) return json(403, { error: 'missing X-Pry header' });
    const path = decodePath(url.pathname);
    const hit = path === null ? null : match(method, path);
    if (!hit) return notFound();
    const { route, params } = hit;

    const bearer = /^Bearer (\S+)$/i.exec(req.headers.get('authorization') || '');
    if (changes && !bearer) {
      const origin = req.headers.get('origin');
      let same = origin === null;
      if (!same) { try { same = new URL(origin).host === url.host; } catch { same = false; } }
      if (!same) return json(403, { error: 'cross-site request refused' });
    }
    const token = bearer ? bearer[1] : cookieToken(req);
    // An access token is never read from a request that came over plain http (it would cross the network in the clear).
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
    if (token && url.protocol !== 'https:' && !local && req.headers.get('x-forwarded-proto') !== 'https') return json(403, { error: 'use the https address: access tokens are never accepted over plain http' });
    const principal = token ? await accounts.authenticate(token, ip) : null;

    if (route.auth === 'user' && !principal) throw new HttpError(401, 'sign in first');
    if (route.auth === 'deployer') {
      if (!principal) throw new HttpError(401, 'sign in first');
      if (!principal.deployer) throw new HttpError(403, 'only the deployer can do this');
    }
    const c = { req, url, params, principal, ip, kv, blobs, nodes, accounts, objects, flat, config: cfg, gate, ownerOfId };
    c.repoAt = async (address, min) => gate(principal, await toPath(address), min, { repo: true }); // another project this caller may use
    c.body = (cap) => readBody(req, cap);
    c.json = (cap) => readJSON(req, cap);
    if (params.owner !== undefined) params.repo = `${params.owner}/${params.name}`;
    if (route.auth === 'level') c.target = await gate(principal, await toPath(params.repo ?? params.path), route.min, { repo: params.repo !== undefined });
    const out = await route.handler(c);
    if (method === 'POST' && (path === '/api/folders' || path === '/api/repos' || path === '/api/signup')) await maybePurge();
    return out instanceof Response ? out : json(200, out);
  }

  return inner;
  };

  return async function handle(req, ctx = {}) {
    let api = true;
    try { api = new URL(req.url).pathname.startsWith('/api/'); } catch { /* keep api headers */ }
    let res;
    try { res = await app(cachedKV(store))(req, typeof ctx?.ip === 'string' ? ctx.ip : ''); } catch (e) { res = errorResponse(e); }
    return secure(res, api);
  };
}
