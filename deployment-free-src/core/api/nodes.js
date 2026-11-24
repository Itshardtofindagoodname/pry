// Folders and projects, with the same shapes and rules as the local server (internal/hub/folders.go and hub.go):
// a project has a flat name ("app") wherever it lives; a folder only groups projects and decides who can see them.
// Internally a project is a node in the folder tree (core/nodes.js) and core/flat.js maps its name to that node.
import { HttpError } from '../errors.js';
import { validName } from '../names.js';
import { kvGetMany } from '../kv.js';
import { json } from './json.js';
import { loadMeta, metaView, folderOf } from './sync.js';
import { aboutAt } from '../about.js';

const optStr = (v, what) => { if (v !== undefined && v !== null && typeof v !== 'string') throw new HttpError(400, `${what} must be text`); return v ?? undefined; };
const clean = (p) => String(p ?? '').replace(/^\/+|\/+$/g, '');

// A project is addressed as owner/name wherever it sits.
export const addressOf = (n) => `${n.owner}/${n.name}`;
const entryOf = (c, it) => (it.kind === 'repo' ? { ...it, path: `${it.owner}/${it.name}` } : { ...it, path: it.path ?? it.name });

export async function roots(c) {
  const r = await c.nodes.listRoots(c.principal);
  return { items: r.items.filter((i) => !i.space), truncated: r.truncated };
}
export async function shared(c) {
  const r = await c.nodes.sharedWithMe(c.principal);
  return { ...r, items: r.items.map((i) => entryOf(c, i)) };
}

// ---- creating ----

export async function createFolder(c) {
  const b = await c.json();
  const parent = clean(optStr(b.parent, 'parent'));
  const name = optStr(b.name, 'name');
  if (!name) throw new HttpError(400, 'name is required');
  let vis = optStr(b.visibility, 'visibility') || undefined;
  if (vis === 'org') vis = 'private';
  if (parent) await c.gate(c.principal, parent, 'write'); // uniform 404/401/403 before nodes touches anything
  const r = await c.nodes.createFolder(c.principal, parent, name, vis);
  return json(201, { ...r, name, kind: 'folder' });
}

export async function createRepo(c) {
  const b = await c.json();
  let name = optStr(b.name, 'name');
  if (!name) throw new HttpError(400, 'name is required');
  let parent = clean(optStr(b.parent, 'parent'));
  if (!parent && name.includes('/')) { // "team/app": the folder and the name together
    const i = name.lastIndexOf('/');
    parent = name.slice(0, i); name = name.slice(i + 1);
  }
  validName(name, { top: true });
  let vis = optStr(b.visibility, 'visibility') || undefined;
  if (vis === 'org') vis = undefined;
  if (vis !== undefined && !['public', 'private', 'inherit'].includes(vis)) throw new HttpError(400, 'visibility must be public, private or inherit');
  if (parent) await c.gate(c.principal, parent, 'write');
  const made = await makeRepo(c, name, parent, vis);
  return json(201, { name: made.addr, path: made.addr, kind: 'repo', id: made.id });
}

// Makes the project <you>/<name>. In a folder it is as visible as the folder unless said otherwise; in your own space
// it is private unless said otherwise. The address is taken first, so two creations at once cannot both win.
export async function makeRepo(c, name, parent, vis) {
  validName(name, { top: true });
  const addr = `${c.principal.name}/${name}`;
  await c.flat.claim(addr);
  try {
    const made = await c.nodes.createRepo(c.principal, parent || c.principal.name, name, parent ? (vis ?? 'inherit') : (vis === 'inherit' ? 'private' : vis ?? 'private'));
    await c.flat.set(addr, made.id);
    return { id: made.id, addr };
  } catch (e) { await c.flat.release(addr); throw e; }
}

// ---- what a node looks like ----

function nodeView(t) {
  const n = t.node;
  const v = { name: n.name, kind: n.kind, visibility: n.visibility, ...(n.people ? { people: n.people } : {}), ...(n.owner ? { owner: n.owner } : {}) };
  if (n.kind === 'repo') v.folder = folderOf(t.chain);
  return v;
}

export async function node(c) {
  const t = c.target;
  const repo = t.node.kind === 'repo';
  const out = { path: repo ? addressOf(t.node) : t.path, level: t.level, node: nodeView(t) };
  if (!repo) out.children = (await c.nodes.listChildren(c.principal, t.path)).map((i) => entryOf(c, i));
  return out;
}

export async function tree(c) {
  return { path: c.target.path, items: (await c.nodes.listChildren(c.principal, c.target.path)).map((i) => entryOf(c, i)) };
}

// ---- lists ----

async function cardOf(c, t) {
  const id = t.repoId;
  const [m, r, p] = await kvGetMany(c.kv, ['meta:' + id, 'refs:' + id, 'packs:' + id]);
  const doc = m && typeof m.value === 'object' ? m.value : {};
  const refs = { lanes: r?.value?.lanes ?? {}, marks: r?.value?.marks ?? {} };
  const lanes = Object.keys(refs.lanes).length;
  const dl = typeof doc.defaultLane === 'string' ? doc.defaultLane : 'main';
  const tip = [dl, 'main', ...Object.keys(refs.lanes).sort()].map((n) => refs.lanes[n]).find((h) => typeof h === 'string');
  return {
    name: addressOf(t.node), meta: metaView({ target: t }, doc), access: t.level,
    stored: (p?.value?.packs ?? []).reduce((s, x) => s + (x.size || 0), 0), raw: 0, logical: 0, files: 0, moments: 0, lanes, empty: lanes === 0,
    ...(tip ? { about: await aboutAt(c.objects, id, tip) } : {}),
  };
}

// Every project the caller may see (public ones for anyone), like GET /api/repos on the local server.
export async function repos(c) {
  const out = [];
  // Projects in your own space that have no address yet (pushed by an older version) get one now.
  if (c.principal && !c.principal.deployer) {
    try {
      for (const it of (await c.nodes.listChildren(c.principal, c.principal.name)) ?? []) {
        if (it.kind === 'repo') { const a = `${c.principal.name}/${it.name}`; if (!(await c.flat.has(a)) && !(await c.flat.adopt(it.name, c.ownerOfId, c.principal.name))) { const id = (await c.nodes.getChain(a))?.at(-1)?.id; if (id) { try { await c.flat.claim(a); await c.flat.set(a, id); } catch { /* taken */ } } } }
      }
    } catch { /* no space yet */ }
  }
  for (let name of (await c.flat.names()).slice(0, 300)) {
    if (!name.includes('/')) name = await c.flat.adopt(name, c.ownerOfId); // pushed before projects had addresses
    const id = name ? await c.flat.idOf(name) : null;
    const path = id ? await c.nodes.pathOfId(id) : null;
    if (!path) continue;
    let t;
    try { t = await c.nodes.resolve(c.principal, path); } catch { continue; }
    if (t.node.kind === 'repo') out.push(await cardOf(c, t));
  }
  return out.sort((a, b) => (b.meta.updated || 0) - (a.meta.updated || 0));
}

// What anyone may browse without signing in: the top-level folders that hold public projects, and public projects that sit in
// somebody's own space. Looked up as nobody, so nothing private (or merely hidden) can ever appear.
export async function explore(c) {
  const folders = new Map(), projects = [];
  for (const addr of (await c.flat.names()).slice(0, 300)) {
    if (!addr.includes('/')) continue;
    const id = await c.flat.idOf(addr);
    const path = id ? await c.nodes.pathOfId(id) : null;
    if (!path) continue;
    let t;
    try { t = await c.nodes.resolve(null, path); } catch { continue; }
    if (t.node.kind !== 'repo') continue;
    const top = t.chain[0];
    if (top.space) projects.push({ path: addr, name: t.node.name, owner: t.node.owner, kind: 'repo', visibility: 'public' });
    else {
      const f = folders.get(top.name) ?? { path: top.name, name: top.name, kind: 'folder', visibility: top.visibility, projects: 0 };
      f.projects++;
      folders.set(top.name, f);
    }
  }
  const byName = (a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : 1);
  return { folders: [...folders.values()].sort(byName), projects: projects.sort(byName) };
}

// Folders the caller may put projects into (write access), flat, for pickers.
export async function folders(c) {
  const out = [];
  const walk = async (items, depth) => {
    for (const it of items) {
      if (it.kind !== 'folder' || it.space) continue;
      if (it.level === 'write' || it.level === 'admin') out.push({ path: it.path, name: it.name, kind: 'folder', visibility: it.visibility, level: it.level });
      if (depth < 8 && out.length < 200) await walk((await c.nodes.listChildren(c.principal, it.path)).map((x) => ({ ...x, path: `${it.path}/${x.name}` })), depth + 1);
    }
  };
  await walk((await c.nodes.listRoots(c.principal)).items, 0);
  return { items: out.sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase())) };
}

// ---- changing ----

export async function people(c) {
  const { user, role } = await c.json();
  if (typeof user !== 'string') throw new HttpError(400, 'user is required');
  return c.nodes.setPeople(c.principal, c.target.path, user, role ?? null);
}

export async function visibility(c) {
  const { visibility: v } = await c.json();
  return c.nodes.setVisibility(c.principal, c.target.path, v);
}

// Put a project into a folder (to = "" takes it out, into its owner's own space), keeping its name.
export async function move(c) {
  const { to } = await c.json();
  const dest = clean(optStr(to, 'to'));
  const t = c.target;
  if (t.node.kind !== 'repo') throw new HttpError(501, 'moving folders is not supported yet: make a new folder and move the projects into it');
  const r = await c.nodes.move(c.principal, t.path, dest || c.principal.name);
  // into a folder = under the folder's rules (its people can open it); mark it private afterwards to hide it from them
  if (dest) await c.nodes.setVisibility(c.principal, r.path, 'inherit');
  return { ...r, folder: dest };
}

// Deleting a folder never deletes what is inside: its projects leave and become private, in your own space.
async function keepProjects(c, folderPath) {
  const kids = await c.nodes.listChildren(c.principal, folderPath);
  for (const k of kids) {
    const p = `${folderPath}/${k.name}`;
    if (k.kind === 'folder') { await keepProjects(c, p); continue; }
    const moved = await c.nodes.move(c.principal, p, c.principal.name);
    await c.nodes.setVisibility(c.principal, moved.path ?? `${c.principal.name}/${k.name}`, 'private');
  }
}

export async function remove(c) {
  const t = c.target;
  if (t.node.kind === 'folder') await keepProjects(c, t.path);
  return c.nodes.remove(c.principal, t.path);
}

// DELETE /api/r/:repo?confirm=name  (what the project settings page calls)
export async function removeRepo(c) {
  const a = addressOf(c.target.node);
  if (c.url.searchParams.get('confirm') !== a && c.url.searchParams.get('confirm') !== c.target.node.name) throw new HttpError(400, `pass ?confirm=${a} to delete`);
  return c.nodes.remove(c.principal, c.target.path);
}

export async function trash(c) {
  const items = await c.nodes.listTrash(c.principal);
  return items.map((t) => ({ id: t.trashId, name: t.path.split('/').pop(), path: t.path, kind: t.kind, deleted: Math.floor((t.deleted || 0) / 1000) }));
}
export const restore = (c) => c.nodes.restore(c.principal, c.params.id);
export const purge = (c) => c.nodes.purge(c.principal, c.params.id);

// ---- small things the web app asks for ----

export async function org(c) {
  return { org: { name: c.config.name, defaultAccess: 'none', allowPublic: true, customCss: '', trashDays: c.config.trashDays }, users: [], mode: 'org' };
}

export async function pin(c) {
  const b = await c.json();
  const pinned = b.pinned ?? b.Pinned; // the web app sends it in lower case
  if (typeof pinned !== 'boolean') throw new HttpError(400, 'pinned must be true or false');
  const cur = await loadMeta(c);
  await c.kv.put('meta:' + c.target.repoId, { ...cur.doc, featured: pinned, updated: Math.floor(Date.now() / 1000) }, { ifVersion: cur.version });
  return { pinned };
}
