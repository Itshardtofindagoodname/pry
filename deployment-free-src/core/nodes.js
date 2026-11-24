// Folders and repos. Every mutation resolves the chain and calls effectiveAccess BEFORE changing anything.
//
// KV layout:
//   node:<id>        {id, kind, name, owner, visibility, people, parent (id|null), path, created, bytes, space?, deleted?}
//   path:<lowerpath> id            lookup cache; a hit is only trusted if the node's parent chain spells the same path
//   children:<id>    [{id, name}]  sibling index; CAS on it is what makes names unique inside a folder
//   owner:<lower>    {bytes, nodes, top}  per-owner usage
//   trash:<id>       {id, owner, path, kind, deleted, expires, by}
// Access is always decided from parent pointers (node.parent), never from the path index, so a stale index entry can
// only ever produce a 404.
import { randomBytes } from 'node:crypto';
import { ConflictError } from './kv.js';
import { parseAddress, validName } from './names.js';
import { effectiveAccess, LEVELS } from './access.js';
import { HttpError } from './errors.js';

export const MAX_TOP_FOLDERS = 20; // top-level folders/repos per user (personal space not counted)
// The first node above that is not public (it keeps everything below it from being public too), or null.
function closedBy(chain) {
  let eff = 'private', at = null;
  for (const n of chain) {
    if (n.visibility === 'public' || n.visibility === 'private') { eff = n.visibility; at = n; }
    if (eff !== 'public') return at ?? n;
  }
  return null;
}
const closedMsg = (chain) => (closedBy(chain)?.space
  ? 'your account is private, so nothing in it can be public. Make your account public first (on your profile page); your other projects stay private'
  : 'cannot be public inside a private folder');

export const MAX_NODES = 200; // folders + repos per owner, trash included until purged
export const MAX_PEOPLE = 50; // entries per node; keeps node documents small
export const TRASH_DAYS = 30;
const MAX_DEPTH = 8; // R14
const MAX_SUBTREE = 2000;
const RETRIES = 5;
const PURGE_CLAIM_MS = 10 * 60_000;
const DAY = 86_400_000;
const ID_RE = /^[0-9a-f]{32}$/;
const ROLES = new Set(['read', 'write', 'admin']);
const VIS = new Set(['public', 'private', 'inherit']);

const lc = (s) => String(s).toLowerCase();
const notFound = () => new HttpError(404, 'not found');
const busy = () => new HttpError(409, 'busy, try again');
const nk = (id) => 'node:' + id;
const pk = (lower) => 'path:' + lower;
const ck = (id) => 'children:' + id;
const ok = (lower) => 'owner:' + lower;
const tk = (id) => 'trash:' + id;
const mk = (lower) => 'member:' + lower;
const rk = (lower) => 'roots:' + lower;
const tok = (lower) => 'trash-of:' + lower;
// The one ownership predicate for move/remove/restore: owner of the item or of a folder above it, right now.
const ownsChain = (chain, who) => chain.some((n) => lc(n.owner) === who);
const pathOf = (chain) => chain.map((n) => n.name).join('/');
const ignoreConflict = (e) => { if (!(e instanceof ConflictError)) throw e; };

// Effective visibility of the last node (nearest explicit value going up, default private).
function effVis(chain) {
  let eff = 'private';
  for (const n of chain) if (n.visibility === 'public' || n.visibility === 'private') eff = n.visibility;
  return eff;
}
// True when every node of the chain is effectively public, i.e. a public child is allowed below it.
function openChain(chain) {
  let eff = 'private';
  for (const n of chain) {
    if (n.visibility === 'public' || n.visibility === 'private') eff = n.visibility;
    if (eff !== 'public') return false;
  }
  return true;
}
// Does the subtree contain a node that is public with no private node between it and the subtree root?
function view(n, level) {
  if (level === 'none') return { name: n.name, kind: n.kind };
  const { people, deleted, ...rest } = n;
  return level === 'admin' ? { ...rest, people: { ...people } } : rest;
}
// Entry shape for listings (listChildren, listRoots, sharedWithMe): no people, no owner, no id.
const entry = (n, level, path) => ({ ...(path ? { path } : {}), name: n.name, kind: n.kind, visibility: n.visibility, level, ...(n.space ? { space: true } : {}), ...(n.kind === 'repo' ? { owner: n.owner } : {}) });
const MAX_MEMBER = 500; // ids kept per index (member:, roots:, trash-of:)
export const MAX_LIST = 100; // entries returned by listRoots / sharedWithMe
export const MAX_CHILDREN = 1000; // entries per folder

function hasOpenPublic(sub, rootVis) {
  const open = new Map();
  for (const { node } of sub) {
    const v = open.size === 0 ? rootVis : node.visibility;
    const above = open.size === 0 ? true : open.get(node.parent);
    if (above && v === 'public') return true;
    open.set(node.id, above && v !== 'private');
  }
  return false;
}

export function createNodes(kv, {
  accountCapBytes = 500 * 2 ** 20, trashDays = TRASH_DAYS, maxTopFolders = MAX_TOP_FOLDERS, maxNodes = MAX_NODES,
  now = Date.now, onPurge = async () => {}, maxSubtree = MAX_SUBTREE,
} = {}) {
  // Compare-and-swap edit with bounded retry. fn gets the current value (undefined if absent) and may throw to abort.
  async function cas(key, fn) {
    for (let i = 0; i < RETRIES; i++) {
      const cur = await kv.get(key);
      const next = await fn(cur ? cur.value : undefined);
      try { await kv.put(key, next, { ifVersion: cur ? cur.version : null }); return next; } catch (e) { ignoreConflict(e); }
    }
    throw busy();
  }

  async function getNode(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const r = await kv.get(nk(id));
    return r ? r.value : null;
  }

  // Chain root..node by parent pointers; null if anything is missing, deleted, too deep or cyclic (fail closed).
  async function chainOf(id) {
    const chain = [];
    for (let cur = id; cur !== null;) {
      if (chain.length >= MAX_DEPTH) return null;
      const n = await getNode(cur);
      if (!n || n.deleted || chain.some((c) => c.id === n.id)) return null;
      chain.unshift(n);
      cur = n.parent;
    }
    return chain;
  }

  async function getChain(path) {
    const lower = parseAddress(path).map(lc).join('/');
    const hit = await kv.get(pk(lower));
    if (!hit) return null;
    const chain = await chainOf(hit.value);
    return chain && lc(pathOf(chain)) === lower ? chain : null;
  }

  // Internal: raw nodes (with people) for access decisions. Never hand this to a serializer.
  async function resolveRaw(principal, path) {
    const chain = await getChain(path);
    const level = chain ? effectiveAccess(principal, chain) : 'none';
    if (level === 'none') throw notFound(); // missing and hidden look the same
    const node = chain[chain.length - 1];
    return { node, chain, level, repoId: node.id, path: pathOf(chain) };
  }

  // Public: what the caller may see. people only at admin; ancestors the caller cannot see are just {name, kind}.
  async function resolve(principal, path) {
    const r = await resolveRaw(principal, path);
    const chain = r.chain.map((n, i) => view(n, i === r.chain.length - 1 ? r.level : effectiveAccess(principal, r.chain.slice(0, i + 1))));
    return { ...r, node: chain[chain.length - 1], chain };
  }

  async function need(principal, path, min) {
    const r = await resolveRaw(principal, path);
    if (LEVELS[r.level] < LEVELS[min]) throw new HttpError(403, 'not allowed'); // they can see it, so 403 reveals nothing
    return r;
  }

  // Who may change things: a signed-in, non-deployer user. Returns the lowercase name.
  function actor(principal) {
    if (!principal || typeof principal.name !== 'string' || !principal.name) throw new HttpError(401, 'sign in first');
    if (principal.deployer || lc(principal.name) === 'deployer') throw new HttpError(403, 'the deployer account manages accounts only');
    return lc(principal.name);
  }

  async function bumpOwner(lower, d) {
    return cas(ok(lower), (u = {}) => {
      const next = { bytes: u.bytes || 0, nodes: u.nodes || 0, top: u.top || 0 };
      for (const f of Object.keys(d)) next[f] = Math.max(0, next[f] + d[f]);
      if (d.bytes > 0 && next.bytes > accountCapBytes) throw new HttpError(413, 'storage limit reached for this account');
      if (d.nodes > 0 && next.nodes > maxNodes) throw new HttpError(403, `limit of ${maxNodes} folders and repos reached`);
      if (d.top > 0 && next.top > maxTopFolders) throw new HttpError(403, `limit of ${maxTopFolders} top-level folders reached`);
      return next;
    });
  }

  // Top-level names: the path key itself is the lock (users and folders share it). Stale keys are cleaned up.
  async function claimTop(lower, id) {
    for (let i = 0; i < RETRIES; i++) {
      try { await kv.put(pk(lower), id, { ifVersion: null }); return true; } catch (e) { ignoreConflict(e); }
      const cur = await kv.get(pk(lower));
      if (!cur) continue;
      if (cur.value === id) return true;
      const chain = await chainOf(cur.value);
      if (chain && lc(pathOf(chain)) === lower) return false;
      await kv.delete(pk(lower), { ifVersion: cur.version }).catch(ignoreConflict);
    }
    throw busy();
  }

  async function dropPathKey(lower, id) {
    const cur = await kv.get(pk(lower));
    if (cur && cur.value === id) await kv.delete(pk(lower), { ifVersion: cur.version }).catch(ignoreConflict);
  }

  // Adds {id,name} to a folder's index; 409 if a live sibling has the same name (case-insensitive). Atomic via CAS.
  async function addChild(parentId, id, name) {
    await cas(ck(parentId), async (list = []) => {
      const out = [];
      for (const c of list) {
        if (c.id === id) continue;
        if (lc(c.name) === lc(name)) {
          const n = await getNode(c.id);
          if (n && !n.deleted && n.parent === parentId) throw new HttpError(409, 'that name is taken here');
          continue; // stale entry
        }
        out.push(c);
      }
      if (out.length >= MAX_CHILDREN) throw new HttpError(413, `a folder can hold at most ${MAX_CHILDREN} items`);
      return [...out, { id, name }];
    });
  }
  const removeChild = (parentId, id) => cas(ck(parentId), (list = []) => list.filter((c) => c.id !== id));

  // Live subtree in BFS order (parents before children), with each node's path relative to the root (root included).
  // A purge run's claim on a trash entry; one older than PURGE_CLAIM_MS belongs to a run that died.
  // A purge's or a restore's claim on a trash entry; one older than PURGE_CLAIM_MS belongs to a run that died.
  const claimLive = (e) => [e.purging, e.restoring].some((c) => !!c && now() - c.at < PURGE_CLAIM_MS);

  // Undo a (failed or dead) restore so the entry is back to plain "in trash". Idempotent, safe to repeat:
  // re-mark the root deleted with its original visibility, drop its name claim, then release the claim by CAS.
  // Throws if anything fails; the caller then leaves the claim for the takeover rule.
  async function undoRestore(tdoc) {
    const t = tdoc.value;
    const n = await getNode(t.id);
    if (n) {
      await cas(nk(t.id), (x) => {
        if (!x) throw notFound();
        return { ...x, deleted: t.deleted, visibility: t.restoring?.vis0 ?? x.visibility };
      });
      if (n.parent) await removeChild(n.parent, n.id);
      else await dropPathKey(lc(n.name), n.id);
    }
    const { restoring, ...rest } = t;
    await kv.put(tk(t.id), rest, { ifVersion: tdoc.version });
  }

  // A trash-of hint "<id>.<marker>" is valid while that exact trash entry exists.
  async function trashHintValid(token) {
    const [id, marker] = String(token).split('.');
    return (await kv.get(tk(id)))?.value?.marker === marker;
  }

  // By design, a subtree with more than maxSubtree (default 2000) items cannot be moved or restored (413, checked
  // before any write). Purge passes Infinity so it can always delete anything.
  async function subtree(root, cap = maxSubtree) {
    const out = [{ node: root, rel: [root.name] }];
    for (let i = 0; i < out.length; i++) {
      const { node, rel } = out[i];
      if (node.kind !== 'folder') continue;
      const kids = (await kv.get(ck(node.id)))?.value ?? [];
      for (const c of kids) {
        const n = await getNode(c.id);
        if (n && !n.deleted && n.parent === node.id) out.push({ node: n, rel: [...rel, n.name] });
        if (out.length > cap) throw new HttpError(413, `too many items inside (more than ${cap}) for this action`);
      }
    }
    return out;
  }

  // Point the path index (and node.path) at the subtree's new location. Root first so parents resolve before children.
  async function relink(parentChain, sub, { skipRoot = false } = {}) {
    const base = parentChain.map((n) => n.name);
    for (const [i, { node, rel }] of sub.entries()) {
      const path = [...base, ...rel].join('/');
      if (!(skipRoot && i === 0)) await kv.put(pk(lc(path)), node.id);
      await cas(nk(node.id), (n) => { if (!n) throw notFound(); return { ...n, path }; });
    }
  }

  // Id lists (member:<lower> = nodes listing the user in people; roots:<lower> = top-level nodes they own;
  // trash-of:<lower> = trash ids). Only HINTS for listings: every listed id is re-resolved and access recomputed.
  // When an index is full even after pruning stale ids, the add is skipped silently: the share/create itself still
  // succeeds, the listing may just miss that item. Never an error, so nobody learns how many shares a person has.
  async function indexAdd(key, id, stillValid) {
    try {
      await cas(key, async (list = []) => {
        if (list.includes(id)) return list;
        if (list.length >= MAX_MEMBER) {
          const keep = [];
          for (const x of list) if (await stillValid(x)) keep.push(x);
          list = keep;
          if (list.length >= MAX_MEMBER) return list;
        }
        return [...list, id];
      });
    } catch (e) { if (e.status !== 409) throw e; } // busy index: also only a missed hint
  }
  const indexDel = (key, id) => cas(key, (list = []) => list.filter((x) => x !== id)).catch(() => {});

  // Ids from an index -> at most MAX_LIST entries the principal can see, plus whether more were left out.
  async function listFrom(principal, ids, keep) {
    const items = [];
    let truncated = false;
    for (const id of [...new Set(ids)].slice(0, MAX_MEMBER)) {
      const chain = await chainOf(id);
      if (!chain || !keep(chain)) continue;
      const n = chain[chain.length - 1];
      const level = effectiveAccess(principal, chain);
      if (level === 'none') continue;
      if (items.length >= MAX_LIST) { truncated = true; break; }
      items.push(entry(n, level, pathOf(chain)));
    }
    return { items: items.sort((a, b) => (lc(a.path) < lc(b.path) ? -1 : 1)), truncated };
  }

  const newNode = (kind, name, owner, visibility, parent, path) =>
    ({ id: randomBytes(16).toString('hex'), kind, name, owner, visibility, people: {}, parent, path, created: now(), bytes: 0 });

  async function create(principal, parentPath, name, visibility, kind) {
    const who = actor(principal);
    const top = parentPath === '' || parentPath == null;
    let parentChain = [];
    if (!top) {
      const r = await need(principal, parentPath, 'write');
      if (r.node.kind !== 'folder') throw new HttpError(400, 'not a folder');
      parentChain = r.chain;
    }
    const key = validName(name, { top });
    if (top && key === 'deployer') throw new HttpError(400, 'reserved name');
    if (parentChain.length + 1 > MAX_DEPTH) throw new HttpError(400, `folders can be at most ${MAX_DEPTH} levels deep`);
    if (visibility !== undefined && !VIS.has(visibility)) throw new HttpError(400, 'visibility must be public, private or inherit');
    let vis = visibility ?? (top ? 'private' : 'inherit');
    if (top && vis === 'inherit') vis = 'private';
    if (vis === 'public' && !openChain(parentChain)) throw new HttpError(409, closedMsg(parentChain));
    if (top && (await kv.get('user:' + key))) throw new HttpError(409, 'that name is taken');

    await bumpOwner(who, { nodes: 1, top: top ? 1 : 0 });
    const parent = top ? null : parentChain[parentChain.length - 1].id;
    const node = newNode(kind, name, principal.name, vis, parent, [...parentChain.map((n) => n.name), name].join('/'));
    try {
      await kv.put(nk(node.id), node, { ifVersion: null });
      if (top) {
        if (!(await claimTop(key, node.id))) throw new HttpError(409, 'that name is taken');
        await indexAdd(rk(who), node.id, async (x) => (await getNode(x))?.parent === null);
      } else { await addChild(parent, node.id, name); await kv.put(pk(lc(node.path)), node.id); }
    } catch (e) {
      await kv.delete(nk(node.id)).catch(() => {});
      await bumpOwner(who, { nodes: -1, top: top ? -1 : 0 }).catch(() => {});
      throw e;
    }
    return { id: node.id, path: node.path, kind };
  }

  return {
    getChain,
    resolve,

    // The current folder path of a node (null when it is gone, in the trash, or unreachable).
    async pathOfId(id) {
      const chain = await chainOf(id);
      return chain ? pathOf(chain) : null;
    },

    // Personal space: top-level private folder owned by the user. Idempotent; 409 if a folder already has the name.
    async ensureSpace(name) {
      const lower = validName(name, { top: true });
      if (lower === 'deployer') throw new HttpError(400, 'reserved name');
      for (let i = 0; i < RETRIES; i++) {
        const hit = await kv.get(pk(lower));
        const chain = hit ? await chainOf(hit.value) : null;
        if (chain && lc(pathOf(chain)) === lower) {
          const n = chain[0];
          if (n.space && lc(n.owner) === lower) return { id: n.id, path: n.name, kind: 'folder' };
          throw new HttpError(409, 'that name is taken');
        }
        const node = { ...newNode('folder', name, name, 'public', null, name), space: true }; // public so that a project in it can be made public; projects there are created private
        await kv.put(nk(node.id), node, { ifVersion: null });
        if (await claimTop(lower, node.id)) return { id: node.id, path: name, kind: 'folder' };
        await kv.delete(nk(node.id)); // lost a race; the next round sees the winner
      }
      throw busy();
    },

    createFolder: (principal, parentPath, name, visibility) => create(principal, parentPath, name, visibility, 'folder'),
    createRepo: (principal, parentPath, name, visibility) => create(principal, parentPath, name, visibility, 'repo'),

    // Only visible children; no counts or hints about hidden ones; no people maps.
    async listChildren(principal, path) {
      const r = await resolveRaw(principal, path); // raw chain: effectiveAccess needs the people maps
      if (r.node.kind !== 'folder') return [];
      const out = [];
      for (const c of (await kv.get(ck(r.node.id)))?.value ?? []) {
        const n = await getNode(c.id);
        if (!n || n.deleted || n.parent !== r.node.id) continue;
        const level = effectiveAccess(principal, [...r.chain, n]);
        if (level !== 'none') out.push(entry(n, level));
      }
      return out.sort((a, b) => (lc(a.name) < lc(b.name) ? -1 : 1));
    },

    // Top-level items the caller may see: own space, top-level items they own, top-level items listing them.
    // Anonymous callers get [] (public things are reached by direct path only).
    async listRoots(principal) {
      if (!principal || typeof principal.name !== 'string' || !principal.name) return { items: [], truncated: false };
      const who = lc(principal.name);
      const space = (await kv.get(pk(who)))?.value;
      const ids = [...(space ? [space] : []), ...((await kv.get(rk(who)))?.value ?? []), ...((await kv.get(mk(who)))?.value ?? [])];
      return listFrom(principal, ids, (chain) => chain.length === 1);
    },

    // Items at any depth that list the caller in people and are not owned by them.
    async sharedWithMe(principal) {
      if (!principal || typeof principal.name !== 'string' || !principal.name) return { items: [], truncated: false };
      const who = lc(principal.name);
      return listFrom(principal, (await kv.get(mk(who)))?.value ?? [], (chain) => {
        const n = chain[chain.length - 1];
        return lc(n.owner) !== who && Object.hasOwn(n.people || {}, who);
      });
    },

    async setPeople(principal, path, user, role) {
      actor(principal);
      const r = await need(principal, path, 'admin');
      if (role !== null && !ROLES.has(role)) throw new HttpError(400, 'role must be read, write or admin');
      if (role !== null && LEVELS[role] > LEVELS[r.level]) throw new HttpError(403, 'cannot grant more than your own access');
      let lower;
      try { lower = validName(user, { top: true }); } catch { throw new HttpError(400, 'no such user'); }
      if (lower === 'deployer') throw new HttpError(400, 'the deployer cannot be added');
      if (lower === lc(r.node.owner)) throw new HttpError(400, 'the owner always has admin');
      if (role !== null && !(await kv.get('user:' + lower))) throw new HttpError(400, 'no such user');
      const id = r.node.id;
      if (role !== null) await indexAdd(mk(lower), id, async (x) => { const n = await getNode(x); return !!n && Object.hasOwn(n.people || {}, lower); });
      const next = await cas(nk(id), (n) => {
        if (!n || n.deleted) throw notFound();
        const rest = Object.entries(n.people || {}).filter(([k]) => lc(k) !== lower).map(([k, v]) => [lc(k), v]);
        if (role !== null) rest.push([lower, role]);
        if (rest.length > MAX_PEOPLE) throw new HttpError(400, `at most ${MAX_PEOPLE} people per item`);
        return { ...n, people: Object.fromEntries(rest) }; // fromEntries: own props, safe for names like "constructor"
      });
      if (role === null) await indexDel(mk(lower), id); // a leftover id is harmless: listings recompute access
      return { people: next.people };
    },

    async setVisibility(principal, path, vis) {
      actor(principal);
      const r = await need(principal, path, 'admin');
      if (!VIS.has(vis)) throw new HttpError(400, 'visibility must be public, private or inherit');
      const top = r.chain.length === 1;
      const v = top && vis === 'inherit' ? 'private' : vis;
      if (v === 'public' && !openChain(r.chain.slice(0, -1))) throw new HttpError(409, closedMsg(r.chain.slice(0, -1)));
      // Making something private is always allowed; inherit children follow it (effectiveAccess does the rest).
      await cas(nk(r.node.id), (n) => {
        if (!n || n.deleted || n.parent !== r.node.parent) throw busy();
        return { ...n, visibility: v };
      });
      return { visibility: v };
    },

    async move(principal, path, newParentPath) {
      const who = actor(principal);
      const src = await need(principal, path, 'admin');
      if (!ownsChain(src.chain, who)) throw new HttpError(403, 'only the owner can move this');
      const node = src.node;
      if (typeof newParentPath !== 'string' || newParentPath === '') throw new HttpError(400, 'pick a folder to move into');
      const dst = await need(principal, newParentPath, 'write');
      if (node.space) throw new HttpError(400, 'a personal space cannot be moved');
      if (dst.node.kind !== 'folder') throw new HttpError(400, 'not a folder');
      if (dst.chain.some((n) => n.id === node.id)) throw new HttpError(400, 'cannot move a folder into itself');
      if (node.parent === dst.node.id) return { id: node.id, path: src.path, kind: node.kind };
      const sub = await subtree(node);
      const deepest = Math.max(...sub.map((s) => s.rel.length));
      if (dst.chain.length + deepest > MAX_DEPTH) throw new HttpError(400, `folders can be at most ${MAX_DEPTH} levels deep`);
      // Safer default: an inherit item that is private where it is now stays private where it goes.
      const vis = node.visibility === 'inherit' && effVis(src.chain) === 'private' ? 'private' : node.visibility;
      if (!openChain(dst.chain) && hasOpenPublic(sub, vis)) throw new HttpError(409, 'something public inside cannot go into a private folder');

      const oldParent = node.parent;
      const newPath = [...dst.chain.map((n) => n.name), node.name].join('/');
      // 1) re-parent (now unreachable by any path key until relinked), 2) claim the name, 3) re-check for a cycle.
      await cas(nk(node.id), (n) => {
        if (!n || n.deleted || n.parent !== oldParent) throw busy();
        return { ...n, parent: dst.node.id, visibility: vis, path: newPath };
      });
      const undo = () => cas(nk(node.id), (n) => (n ? { ...n, parent: oldParent, visibility: node.visibility, path: node.path } : n)).catch(() => {});
      try { await addChild(dst.node.id, node.id, node.name); } catch (e) { await undo(); throw e; }
      const check = await chainOf(dst.node.id);
      if (!check || check.some((n) => n.id === node.id)) { // a concurrent move made a cycle
        await removeChild(dst.node.id, node.id).catch(() => {});
        await undo();
        throw busy();
      }
      if (oldParent) await removeChild(oldParent, node.id);
      else { await bumpOwner(lc(node.owner), { top: -1 }); await indexDel(rk(lc(node.owner)), node.id); }
      await relink(dst.chain, sub);
      for (const { node: n, rel } of sub) await dropPathKey(lc([...src.chain.slice(0, -1).map((x) => x.name), ...rel].join('/')), n.id);
      return { id: node.id, path: newPath, kind: node.kind };
    },

    // Soft delete of the whole subtree. Owners only (of the item or of a folder above it).
    async remove(principal, path) {
      const who = actor(principal);
      const r = await need(principal, path, 'admin');
      if (!ownsChain(r.chain, who)) throw new HttpError(403, 'only the owner can delete this');
      const node = r.node;
      if (node.space) throw new HttpError(400, 'a personal space cannot be deleted');
      const ts = now();
      const expires = ts + trashDays * DAY;
      const marker = randomBytes(16).toString('hex'); // which remove() wrote the entry, so a loser never deletes the winner's
      const wasPrivate = effVis(r.chain) === 'private';
      try {
        await kv.put(tk(node.id), { id: node.id, owner: node.owner, path: r.path, kind: node.kind, deleted: ts, expires, by: principal.name, marker, wasPrivate }, { ifVersion: null });
      } catch (e) { ignoreConflict(e); throw busy(); } // another remove of the same item is in progress
      try {
        await cas(nk(node.id), (n) => {
          if (!n || n.deleted || n.parent !== node.parent) throw busy();
          return { ...n, deleted: ts };
        });
      } catch (e) {
        const cur = await kv.get(tk(node.id)).catch(() => null);
        if (cur && cur.value.marker === marker) await kv.delete(tk(node.id), { ifVersion: cur.version }).catch(() => {});
        throw e;
      }
      // Committed: the node is marked deleted and the entry exists. What follows is only index cleanup and listing
      // hints, all tolerated when stale, so a failure here must not report the (successful) remove as failed.
      try {
        if (node.parent) await removeChild(node.parent, node.id);
        await dropPathKey(lc(r.path), node.id);
        const token = node.id + '.' + marker; // hint per remove, so a later restore/purge only deletes its own hint
        await indexAdd(tok(lc(node.owner)), token, trashHintValid);
        if (lc(node.owner) !== who) await indexAdd(tok(who), token, trashHintValid);
      } catch { /* stale index entries are skipped by every reader */ }
      return { trashId: node.id, expires };
    },

    // The caller's trash: items they own, or that they deleted (restore still re-checks ownership).
    async listTrash(principal) {
      const who = actor(principal);
      const out = [];
      for (const token of (await kv.get(tok(who)))?.value ?? []) {
        const [id, marker] = String(token).split('.');
        const t = (await kv.get(tk(id)))?.value;
        if (t && t.marker === marker && (lc(t.owner) === who || lc(t.by) === who)) {
          out.push({ trashId: t.id, path: t.path, kind: t.kind, deleted: t.deleted, expires: t.expires });
        }
      }
      return out;
    },

    // "Erase for good": the owner of an item in the trash (or of a folder above it) erases it and its stored history now.
    async purge(principal, trashId) {
      const who = actor(principal);
      if (typeof trashId !== 'string' || !ID_RE.test(trashId)) throw notFound();
      const node = await getNode(trashId);
      if (!node || !(await kv.get(tk(trashId)))) throw notFound();
      const parentChain = node.parent === null ? [] : await chainOf(node.parent);
      if (!(lc(node.owner) === who || (parentChain && ownsChain(parentChain, who)))) throw notFound();
      await this.purgeExpired(Infinity, trashId);
      if (await kv.get(tk(trashId))) throw busy(); // another restore or purge is working on it: try again in a moment
      return { ok: true };
    },

    async restore(principal, trashId) {
      const who = actor(principal);
      if (typeof trashId !== 'string' || !ID_RE.test(trashId)) throw notFound();
      let tdoc = await kv.get(tk(trashId));
      if (!tdoc) throw notFound();
      let node = await getNode(trashId);
      if (!node) throw notFound();
      const top = node.parent === null;
      const parentChain = top ? [] : await chainOf(node.parent);
      // Same ownership predicate as move/remove: owner of the item, or of a folder above it right now.
      // Accepted: when an ancestor owner restores it, the quota stays charged to the item's owner (node.owner).
      if (!(lc(node.owner) === who || (parentChain && ownsChain(parentChain, who)))) throw notFound();
      if (claimLive(tdoc.value)) throw busy(); // a purge or another restore is working on it right now
      if (tdoc.value.restoring) { // a restore that died: undo it, then start again from the clean deleted state
        try { await undoRestore(tdoc); } catch (e) { ignoreConflict(e); throw busy(); }
        tdoc = await kv.get(tk(trashId));
        node = await getNode(trashId);
        if (!tdoc || !node) throw notFound();
      }
      const t = tdoc.value;
      if (node.deleted !== t.deleted) throw notFound();
      if (!parentChain || LEVELS[parentChain.length ? effectiveAccess(principal, parentChain) : 'write'] < LEVELS.write) {
        throw new HttpError(409, 'its folder is gone or you can no longer add to it');
      }
      const lower = lc([...parentChain.map((n) => n.name), node.name].join('/'));
      if (top && (await kv.get('user:' + lower))) throw new HttpError(409, 'that name is taken');
      const sub = await subtree(node); // 413 before any write if too large
      if (parentChain.length + Math.max(...sub.map((s) => s.rel.length)) > MAX_DEPTH) throw new HttpError(409, 'folder would be too deep');
      // Same safer default as move: an inherit item that was private where it was deleted comes back private.
      const vis = !top && node.visibility === 'inherit' && t.wasPrivate !== false ? 'private' : node.visibility;
      if (!openChain(parentChain) && hasOpenPublic(sub, vis)) throw new HttpError(409, 'something public inside cannot go into a private folder');
      const setDeleted = (d) => cas(nk(node.id), (n) => {
        if (!n || n.parent !== node.parent) throw busy();
        const { deleted, ...rest } = n;
        return d === undefined ? { ...rest, visibility: vis } : { ...rest, deleted: d, visibility: node.visibility };
      });
      // Two-phase, like purge. Phase 1: claim the trash entry by CAS (a `restoring` marker); purge and other
      // restores see the live claim and skip / get 409. Phase 2: un-delete, claim the name (the same single lock
      // create uses: children-list CAS or top-level path key; a live node's claim is never treated as stale), relink
      // the subtree from the CURRENT ancestor chain, and only then delete the entry at the claim's version.
      // Any failure undoes phase 2 and releases the claim. If even that fails, the claim stays and the takeover rule
      // (PURGE_CLAIM_MS) lets the next restore or purge undo it. A deleted node therefore never loses its entry.
      const claimed = { ...t, restoring: { marker: randomBytes(16).toString('hex'), at: now(), by: who, vis0: node.visibility } };
      let version;
      try { version = await kv.put(tk(trashId), claimed, { ifVersion: tdoc.version }); } catch (e) { ignoreConflict(e); throw busy(); }
      let path;
      try {
        await setDeleted(undefined);
        if (top) { if (!(await claimTop(lower, node.id))) throw new HttpError(409, 'that name is taken'); }
        else await addChild(node.parent, node.id, node.name);
        const fresh = top ? [] : await chainOf(node.parent); // the parent may have moved meanwhile
        if (!fresh) throw new HttpError(409, 'its folder is gone or you can no longer add to it');
        await relink(fresh, sub, { skipRoot: top });
        path = [...fresh.map((n) => n.name), node.name].join('/');
        await kv.delete(tk(trashId), { ifVersion: version }); // commit
      } catch (e) {
        try { await undoRestore({ value: claimed, version }); } catch { /* claim left in place: takeover recovers it */ }
        throw e;
      }
      try { // hints only: remove exactly this entry's token, never a concurrent remove's
        const token = node.id + '.' + t.marker;
        await indexDel(tok(lc(node.owner)), token);
        if (t.by) await indexDel(tok(lc(t.by)), token);
      } catch { /* stale hints are skipped by listTrash */ }
      return { id: node.id, path, kind: node.kind };
    },

    // Hard-deletes expired trash. Returns the repo ids THIS run deleted (also passed to onPurge, in a finally).
    // Safety rules:
    // - A run first claims the trash entry by CAS (a `purging` marker). Overlapping runs skip claimed entries; restore
    //   claims the same entry (a `restoring` marker), so restore and purge exclude each other. A claim older than
    //   PURGE_CLAIM_MS (a run that died) can be taken over; a dead restore is undone first.
    // - Each node doc is deleted with ifVersion FIRST, and its usage is refunded only if that delete succeeded. A node
    //   can therefore be refunded at most once, ever; a crash between delete and refund costs the user quota, never
    //   grants free quota.
    // - Leaves first, root and trash entry last, so a half-done subtree is found again by the next run. A failing
    //   entry releases its claim and is left for the next run; it never stops the others.
    async purgeExpired(t = now(), only = null) { // only: one trash id, erased now whatever its date
      const repoIds = [];
      try {
        for (const key of only ? [tk(only)] : await kv.list('trash:')) {
          let claim = null;
          try {
            let cur = await kv.get(key);
            if (!cur || claimLive(cur.value)) continue;
            if (cur.value.restoring) { // a restore died half-way (expired or not): put the item back in trash
              await undoRestore(cur);
              cur = await kv.get(key);
              if (!cur) continue;
            }
            if (cur.value.expires > t) continue;
            const { purging: _old, ...e } = cur.value;
            const marker = randomBytes(16).toString('hex');
            try {
              claim = { value: { ...e, purging: { marker, at: now() } } };
              claim.version = await kv.put(key, claim.value, { ifVersion: cur.version });
            } catch (err) { claim = null; ignoreConflict(err); continue; } // another run (or a restore) got it
            const root = await getNode(e.id);
            const purgeRoot = !!root && root.deleted === e.deleted; // otherwise the entry is stale (live or gone root)
            if (purgeRoot) {
              const sub = await subtree(root, Infinity);
              for (let i = sub.length - 1; i >= 0; i--) {
                const doc = await kv.get(nk(sub[i].node.id));
                if (!doc) continue;
                const node = doc.value;
                try { await kv.delete(nk(node.id), { ifVersion: doc.version }); } catch (err) { ignoreConflict(err); continue; }
                if (node.kind === 'repo') repoIds.push(node.id);
                await bumpOwner(lc(node.owner), { nodes: -1, top: node.parent === null ? -1 : 0, bytes: -(node.bytes || 0) });
                await kv.delete(ck(node.id)).catch(() => {});
                await dropPathKey(lc(node.path), node.id).catch(() => {});
                if (node.parent === null) await indexDel(rk(lc(node.owner)), node.id);
                for (const p of Object.keys(node.people || {})) await indexDel(mk(lc(p)), node.id);
              }
            }
            // never drop the entry while its deleted root still exists (it would then never be freed)
            if (purgeRoot && (await kv.get(nk(e.id)))) throw new Error('root not deleted yet');
            await kv.delete(key, { ifVersion: claim.version });
            claim = null;
            const token = e.id + '.' + e.marker;
            await indexDel(tok(lc(e.owner)), token);
            if (e.by) await indexDel(tok(lc(e.by)), token);
          } catch {
            // left for the next run: release our claim so it does not wait for the takeover timeout
            if (claim) {
              const { purging, ...rest } = claim.value;
              await kv.put(key, rest, { ifVersion: claim.version }).catch(() => {});
            }
          }
        }
      } finally {
        if (repoIds.length) await onPurge(repoIds);
      }
      return repoIds;
    },

    // Quota. The account charged is ALWAYS the repo node's owner; the first argument is ignored (kept for the plan's
    // signature). Charge: atomic add to owner:<lower>, 413 over the cap, then counted on the repo so purge refunds it.
    // The repo must be live (404 if missing, not a repo, or in trash).
    async chargeBytes(_ownerName, n, repoId) {
      if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'bad size');
      const chain = await chainOf(repoId);
      const repo = chain && chain[chain.length - 1];
      if (!repo || repo.kind !== 'repo') throw notFound();
      const lower = lc(repo.owner);
      await bumpOwner(lower, { bytes: n });
      try {
        await cas(nk(repoId), (x) => { if (!x || x.deleted) throw notFound(); return { ...x, bytes: (x.bytes || 0) + n }; });
      } catch (e) { await bumpOwner(lower, { bytes: -n }).catch(() => {}); throw e; }
    },

    // Refund: never more than the repo itself was charged. Returns the amount actually refunded.
    async refundBytes(_ownerName, n, repoId) {
      if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'bad size');
      const repo = await getNode(repoId);
      if (!repo || repo.deleted || repo.kind !== 'repo') throw notFound();
      let take = 0;
      await cas(nk(repoId), (x) => {
        if (!x || x.deleted) throw notFound();
        take = Math.min(n, x.bytes || 0);
        return { ...x, bytes: (x.bytes || 0) - take };
      });
      await bumpOwner(lc(repo.owner), { bytes: -take });
      return take;
    },
  };
}
