// Sync verbs used by `pry push/pull` (hRefs, hMissing, hPut, hGet, hRef, hGetMeta, hSetMeta in internal/hub/hub.go).
// The router has already gated c.target (a live repo the caller may see at the route's level).
import { posix } from 'node:path';
import { HttpError } from '../errors.js';
import { ConflictError } from '../kv.js';
import { effectiveAccess } from '../access.js';
import { getRefs, updateRef } from '../refs.js';
import { packHashes, unpackHashes, writeObjs } from '../wire.js';
import { json } from './json.js';

const MAX_META = 256 * 1024;
const bin = (bytes) => new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } });

// ---- meta (stored as meta:<repoId>; name/visibility/collaborators come from the node, never from this doc) ----

export async function loadMeta(c) {
  const d = await c.kv.get('meta:' + c.target.repoId);
  return { doc: d && typeof d.value === 'object' && d.value ? d.value : {}, version: d ? d.version : null };
}

// The folder a project sits in ('' when it is just in its owner's own space).
export function folderOf(chain) {
  const names = chain.map((n) => n.name);
  return (chain[0] && chain[0].space === true ? names.slice(1, -1) : names.slice(0, -1)).join('/');
}

// Go DefaultMeta + stored fields. collaborators only for admins (null otherwise, like hGetMeta).
export function metaView(c, doc) {
  const t = c.target;
  return {
    description: '', website: '', license: '', topics: [], icon: 'pry', banner: '', readme: '', docsMode: 'tabs', pinned: [],
    customCss: '', defaultLane: 'main', hidden: [], links: [], theme: 'auto', density: 'comfortable', featured: false,
    editor: { tabSize: 2, wrap: false, lint: true }, archived: false, updated: 0,
    ...doc,
    name: t.node.name,
    visibility: t.node.visibility === 'public' || t.node.visibility === 'inherit' ? t.node.visibility : 'private',
    folder: folderOf(t.chain),
    collaborators: t.level === 'admin' ? { ...(t.node.people || {}) } : null,
    created: Math.floor((t.node.created || 0) / 1000),
  };
}

const LOGO = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico']);
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const bad = (m) => { throw new HttpError(400, m); };

// Port of Meta.Validate (internal/repo/meta.go) with strict types. visibility, collaborators, name, created, forkOf,
// forkedBy and updated in the body are ignored: access is managed only by the node routes.
export function validateMeta(m) {
  const s = (k) => { const v = m[k] ?? ''; if (typeof v !== 'string') bad(`${k} must be text`); if (bytes(v) > 64 * 1024) bad('a field is too long'); return v; };
  const list = (k) => { const v = m[k] ?? []; if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && bytes(x) <= 1024)) bad(`${k} must be a list of text`); return v; };
  const bool = (k) => { const v = m[k] ?? false; if (typeof v !== 'boolean') bad(`${k} must be true or false`); return v; };
  const out = {
    description: s('description'), website: s('website'), license: s('license'), topics: list('topics'), icon: s('icon') || 'pry',
    banner: s('banner'), readme: s('readme'), docsMode: s('docsMode') === 'primary' ? 'primary' : 'tabs', pinned: list('pinned'),
    customCss: s('customCss'), defaultLane: s('defaultLane') || 'main', hidden: list('hidden'), theme: s('theme'),
    density: s('density') === 'compact' ? 'compact' : 'comfortable', featured: bool('featured'), archived: bool('archived'),
  };
  const links = m.links ?? [];
  if (!Array.isArray(links) || !links.every((l) => l && typeof l === 'object' && typeof (l.label ?? '') === 'string' && typeof (l.url ?? '') === 'string')) bad('links must be a list of {label, url}');
  out.links = links.map((l) => ({ label: l.label ?? '', url: l.url ?? '' }));
  const ed = m.editor ?? {};
  if (typeof ed !== 'object' || ed === null || Array.isArray(ed)) bad('editor must be an object');
  const tab = ed.tabSize;
  out.editor = { tabSize: Number.isInteger(tab) && tab >= 1 && tab <= 16 ? tab : 2, wrap: ed.wrap === true, lint: ed.lint !== false };

  if (out.icon !== 'pry') {
    const p = posix.normalize(out.icon.replaceAll('\\', '/'));
    if (p.startsWith('/') || p === '..' || p.startsWith('../') || bytes(p) > 200 || !LOGO.has(posix.extname(p).toLowerCase())) {
      bad('icon must be pry, or the path of an image in the project (png, jpg, gif, webp, svg or ico)');
    }
    out.icon = p;
  }
  if (bytes(out.description) > 500 || bytes(out.banner) > 300 || out.topics.length > 30 || out.links.length > 20 || out.pinned.length > 20 || out.hidden.length > 20) bad('a field is too long');
  if (!['auto', 'dark', 'light'].includes(out.theme)) out.theme = 'auto';
  out.topics = out.topics.map((t) => t.trim().toLowerCase());
  for (const l of out.links) {
    const u = l.url.toLowerCase();
    if (!u.startsWith('https://') && !u.startsWith('http://') && !u.startsWith('mailto:')) bad(`link "${l.label}" must start with http(s):// or mailto:`);
  }
  const w = out.website.toLowerCase();
  if (out.website && !w.startsWith('https://') && !w.startsWith('http://')) bad('website must start with http:// or https://');
  return out;
}

export async function getMeta(c) {
  return metaView(c, (await loadMeta(c)).doc);
}

const ROLES = new Set(['read', 'write', 'admin']);

// The settings page saves the project's visibility and team together with its other settings. Admins only (the router
// gate); every change goes through the same node rules as the dedicated routes, which check access again.
async function applyAccess(c, body) {
  const t = c.target;
  if (typeof body.visibility === 'string' && ['public', 'private', 'inherit'].includes(body.visibility) && body.visibility !== t.node.visibility) {
    await c.nodes.setVisibility(c.principal, t.path, body.visibility);
  }
  const want = body.collaborators;
  if (want && typeof want === 'object' && !Array.isArray(want)) {
    const have = t.node.people || {};
    const lower = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), [k, v]]));
    const w = lower(want), h = lower(have);
    for (const [k, [name, role]] of Object.entries(w)) if (!ROLES.has(role)) throw new HttpError(400, `collaborator ${name}: role must be read, write or admin`);
    // validate everything first, then change: a bad request changes nothing, and nobody locks themselves out
    const me = String(c.principal.name).toLowerCase();
    const owner = String(t.node.owner || '').toLowerCase() === me;
    if (!owner && h[me] && h[me][1] === 'admin' && (!w[me] || w[me][1] !== 'admin')) throw new HttpError(400, "you can't remove your own admin access");
    for (const [k, [name]] of Object.entries(h)) if (!w[k]) await c.nodes.setPeople(c.principal, t.path, name, null);
    for (const [k, [name, role]] of Object.entries(w)) if (!h[k] || h[k][1] !== role) await c.nodes.setPeople(c.principal, t.path, name, role);
  }
}

export async function setMeta(c) { // router gate: admin
  const body = await c.json(MAX_META);
  const before = await loadMeta(c);
  const doc = { ...validateMeta(body), updated: Math.floor(Date.now() / 1000) };
  if (typeof before.doc.forkOf === 'string') { doc.forkOf = before.doc.forkOf; doc.forkedBy = before.doc.forkedBy; }
  await applyAccess(c, body);
  const cur = await loadMeta(c);
  try { await c.kv.put('meta:' + c.target.repoId, doc, { ifVersion: cur.version }); } catch (e) {
    if (e instanceof ConflictError) throw new HttpError(409, 'settings changed while you were saving; reload and try again');
    throw e;
  }
  return metaView({ target: await c.nodes.resolve(c.principal, c.target.path) }, doc); // as it is now, after any access changes
}

// ---- objects and refs ----

export const refs = (c) => getRefs(c.kv, c.target.repoId);

export async function missing(c) {
  const hs = unpackHashes(await c.body(c.config.maxBody));
  return bin(packHashes(await c.objects.missing(c.target.repoId, hs)));
}

// Each upload request is one write on a free Blob plan (about 2,000 a month), so one account may send only so many a day.
async function countPut(c) {
  const key = `pl:${c.principal.name.toLowerCase()}:${Math.floor(Date.now() / 86_400_000)}`;
  for (let i = 0; i < 5; i++) {
    const cur = await c.kv.get(key);
    const n = (cur?.value?.n ?? 0) + 1;
    if (n > c.config.putsPerDay) throw new HttpError(429, 'daily upload limit reached for this account; try again tomorrow');
    try { await c.kv.put(key, { n }, { ifVersion: cur ? cur.version : null }); return; } catch (e) { if (e?.name !== 'ConflictError') throw e; }
  }
  throw new HttpError(429, 'busy, try again');
}

export async function put(c) {
  const id = c.target.repoId;
  await countPut(c);
  if ((await loadMeta(c)).doc.archived === true) throw new HttpError(403, 'this repo is archived (read-only)');
  const body = await c.body(c.config.maxBody);
  const r = await c.objects.put(id, body, {
    // R7: called after every hash is verified, before the blob write; refunded if the write fails.
    charge: async (n) => {
      if ((c.target.node.bytes || 0) + n > c.config.repoCapBytes) throw new HttpError(413, 'this repo has reached its size limit');
      await c.nodes.chargeBytes(null, n, id);
    },
    refund: (n) => c.nodes.refundBytes(null, n, id),
  });
  return { stored: r.stored };
}

export async function get(c) {
  const hs = unpackHashes(await c.body(c.config.maxBody));
  const out = writeObjs(await c.objects.get(c.target.repoId, hs));
  if (out.length > c.config.maxBody) throw new HttpError(413, 'too much at once; ask for fewer objects');
  return bin(out);
}

export async function ref(c) {
  const b = await c.json();
  const { doc } = await loadMeta(c);
  await updateRef({
    kv: c.kv, objects: c.objects, repoId: c.target.repoId, kind: b.kind, name: b.name, old: b.old, new: b.new,
    force: b.force === true, level: c.target.level, archived: doc.archived === true,
  });
  return json(200, { ok: true });
}
