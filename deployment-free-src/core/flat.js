// Project names, like the local server: a project is "app" to its owner, and addressed as "owner/app" on a server that has
// many people. The same name can belong to different people; one person cannot have two projects with the same name,
// whichever folders they sit in. Internally a project is a node in the folder tree (its place decides who can see it);
// this table maps "owner/app" to that node, so moving a project between folders never changes its name or address.
//
//   alias:<owner>/<name> (lowercase) = {id, name}   the claim on the address (created once, atomically)
//   aliasid:<id>                     = {name}       the way back, so purging a project frees its address
import { HttpError } from './errors.js';
import { ConflictError } from './kv.js';

const lc = (s) => String(s).toLowerCase();
const ak = (addr) => 'alias:' + lc(addr);
const ADDR = /^[^/\0]{1,64}\/[^/\0]{1,64}$/;

export function createFlat(kv) {
  return {
    async idOf(addr) {
      if (typeof addr !== 'string' || !ADDR.test(addr)) return null;
      const d = await kv.get(ak(addr));
      return d && d.value.id ? d.value.id : null;
    },
    async has(addr) { return !!(await kv.get(ak(addr))); },
    // Takes the address before the project exists, so two creations at once cannot both win.
    async claim(addr) {
      try { await kv.put(ak(addr), { id: null, name: addr }, { ifVersion: null }); } catch (e) {
        if (e instanceof ConflictError) throw new HttpError(409, `you already have a project named "${addr.split('/')[1]}"`);
        throw e;
      }
    },
    async set(addr, id) {
      await kv.put(ak(addr), { id, name: addr });
      await kv.put('aliasid:' + id, { name: addr });
    },
    async release(addr) { await kv.delete(ak(addr)).catch(() => {}); },
    async releaseId(id) {
      const d = await kv.get('aliasid:' + id);
      if (d) { await kv.delete(ak(d.value.name)).catch(() => {}); await kv.delete('aliasid:' + id).catch(() => {}); }
    },
    // Projects pushed while a name was claimed on its own ("app") get their address ("owner/app") the first time they are
    // looked at, if the project really is that owner's. owner = null: whoever owns it.
    async adopt(name, ownerOf, owner = null) {
      if (typeof name !== 'string' || name.includes('/')) return null;
      const d = await kv.get(ak(name));
      if (!d || !d.value.id) return null;
      const o = await ownerOf(d.value.id);
      if (!o || (owner !== null && lc(o) !== lc(owner))) return null;
      const addr = `${o}/${d.value.name || name}`;
      if (!ADDR.test(addr)) return null;
      try { await kv.put(ak(addr), { id: d.value.id, name: addr }, { ifVersion: null }); } catch (e) { if (e instanceof ConflictError) return null; throw e; }
      await kv.put('aliasid:' + d.value.id, { name: addr });
      await kv.delete(ak(name), { ifVersion: d.version }).catch(() => {});
      return addr;
    },
    async nameOf(id) { const d = await kv.get('aliasid:' + id); return d ? d.value.name : null; },
    async names() { return (await kv.list('alias:')).map((k) => k.slice(6)); },
  };
}
