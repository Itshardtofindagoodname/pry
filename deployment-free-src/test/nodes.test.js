import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKV } from '../core/kv.js';
import { createNodes, MAX_TOP_FOLDERS, MAX_NODES } from '../core/nodes.js';
import { HttpError } from '../core/errors.js';
import { createAccounts } from '../core/accounts.js';

const USERS = ['alice', 'bob', 'junior', 'outsider', 'stranger', 'carol', 'dave', 'erin', 'frank', 'gina'];

async function setup(opts = {}) {
  const kv = memoryKV();
  const nodes = createNodes(kv, { accountCapBytes: 1000, ...opts });
  const u = {};
  for (const n of USERS) { await kv.put('user:' + n, { name: n }); await nodes.ensureSpace(n); u[n] = { name: n }; }
  return { kv, nodes, ...u };
}

const status = (code) => (e) => { assert.ok(e instanceof HttpError || e.status, 'error has a status: ' + e); assert.equal(e.status, code, e.message); return true; };
const is404 = (e) => { assert.ok(e instanceof HttpError); assert.equal(e.status, 404); assert.equal(e.message, 'not found'); return true; };
const level = async (nodes, who, path) => { try { return (await nodes.resolve(who, path)).level; } catch (e) { if (e.status === 404) return 'none'; throw e; } };

// alice owns folder "team" (private) with bob:write and junior:read; repo "secret" private (bob listed), repo "open" inherit.
async function shared() {
  const s = await setup();
  const { nodes, alice } = s;
  await nodes.createFolder(alice, '', 'team', 'private');
  await nodes.setPeople(alice, 'team', 'bob', 'write');
  await nodes.setPeople(alice, 'team', 'junior', 'read');
  await nodes.createRepo(alice, 'team', 'secret', 'private');
  await nodes.setPeople(alice, 'team/secret', 'bob', 'read');
  await nodes.createRepo(alice, 'team', 'open');
  return s;
}

test('junior cannot see a private repo in a shared folder', async () => {
  const { nodes, junior } = await shared();
  assert.equal(await level(nodes, junior, 'team'), 'read');
  assert.equal(await level(nodes, junior, 'team/open'), 'read');
  await assert.rejects(nodes.resolve(junior, 'team/secret'), is404);
});

test('junior sees it after being added to the repo', async () => {
  const { nodes, alice, junior } = await shared();
  await nodes.setPeople(alice, 'team/secret', 'Junior', 'read');
  assert.equal(await level(nodes, junior, 'team/secret'), 'read');
  const { node } = await nodes.resolve(alice, 'team/secret');
  assert.deepEqual(node.people, { bob: 'read', junior: 'read' }); // keys stored lowercase
});

test('outsider added to one repo cannot list the folder', async () => {
  const { nodes, alice, outsider } = await shared();
  await nodes.setPeople(alice, 'team/secret', 'outsider', 'write');
  assert.equal(await level(nodes, outsider, 'team/secret'), 'write');
  await assert.rejects(nodes.listChildren(outsider, 'team'), is404);
  await assert.rejects(nodes.resolve(outsider, 'team/open'), is404);
});

test('moving a private repo under a public folder keeps it hidden', async () => {
  const { nodes, alice, stranger } = await shared();
  await nodes.createFolder(alice, '', 'pub', 'public');
  await nodes.move(alice, 'team/secret', 'pub');
  await assert.rejects(nodes.resolve(stranger, 'pub/secret'), is404);
  await assert.rejects(nodes.resolve(null, 'pub/secret'), is404);
  await assert.rejects(nodes.resolve(alice, 'team/secret'), is404); // old path no longer resolves
  // an inherit repo that was effectively private keeps that when moved out (frozen to private)
  await nodes.move(alice, 'team/open', 'pub');
  await assert.rejects(nodes.resolve(null, 'pub/open'), is404);
  assert.equal((await nodes.resolve(alice, 'pub/open')).node.visibility, 'private');
});

test('moving a public repo under a private folder is refused', async () => {
  const { nodes, alice, stranger } = await shared();
  await nodes.createFolder(alice, '', 'pub', 'public');
  await nodes.createRepo(alice, 'pub', 'site', 'public');
  await assert.rejects(nodes.move(alice, 'pub/site', 'team'), status(409));
  // also a public repo deep inside a moved folder
  await nodes.createFolder(alice, 'pub', 'sub');
  await nodes.createRepo(alice, 'pub/sub', 'deep', 'public');
  await assert.rejects(nodes.move(alice, 'pub/sub', 'team'), status(409));
  assert.equal(await level(nodes, stranger, 'pub/sub/deep'), 'read');
  // a public top-level repo too
  await nodes.createRepo(alice, '', 'toprepo', 'public');
  await assert.rejects(nodes.move(alice, 'toprepo', 'team'), status(409));
});

test('folder public->private then children inherit private', async () => {
  const { nodes, alice, stranger } = await setup();
  await nodes.createFolder(alice, '', 'pub', 'public');
  await nodes.createRepo(alice, 'pub', 'a');
  await nodes.createRepo(alice, 'pub', 'b', 'public');
  assert.equal(await level(nodes, stranger, 'pub/a'), 'read');
  assert.equal(await level(nodes, null, 'pub/b'), 'read');
  await nodes.setVisibility(alice, 'pub', 'private');
  for (const p of ['pub', 'pub/a', 'pub/b']) {
    await assert.rejects(nodes.resolve(stranger, p), is404);
    await assert.rejects(nodes.resolve(null, p), is404);
  }
  // and a child cannot be made public below a private folder
  await assert.rejects(nodes.setVisibility(alice, 'pub/a', 'public'), status(409));
  await assert.rejects(nodes.createRepo(alice, 'pub', 'c', 'public'), status(409));
});

test('non-owner cannot delete', async () => {
  const { nodes, alice, bob, junior, stranger } = await shared();
  await nodes.setPeople(alice, 'team', 'bob', 'admin'); // even a folder admin is not the owner
  await assert.rejects(nodes.remove(bob, 'team/open'), status(403));
  await assert.rejects(nodes.remove(junior, 'team/open'), status(403));
  await assert.rejects(nodes.remove(stranger, 'team/open'), is404);
  await assert.rejects(nodes.remove(null, 'team/open'), status(401));
  assert.equal(await level(nodes, alice, 'team/open'), 'admin');
  await assert.rejects(nodes.remove(alice, 'alice'), status(400)); // a personal space cannot be deleted
});

test('delete then restore returns the whole subtree', async () => {
  const { nodes, alice, bob } = await shared();
  await nodes.createFolder(alice, 'team', 'sub');
  await nodes.createRepo(alice, 'team/sub', 'inner');
  const { trashId } = await nodes.remove(alice, 'team');
  for (const p of ['team', 'team/secret', 'team/sub/inner']) await assert.rejects(nodes.resolve(alice, p), is404);
  assert.deepEqual((await nodes.listTrash(alice)).map((t) => t.path), ['team']);
  assert.deepEqual(await nodes.listTrash(bob), []);
  const r = await nodes.restore(alice, trashId);
  assert.equal(r.path, 'team');
  assert.equal(await level(nodes, bob, 'team/secret'), 'read');
  assert.equal(await level(nodes, alice, 'team/sub/inner'), 'admin');
  assert.deepEqual((await nodes.listChildren(alice, 'team')).map((c) => c.name).sort(), ['open', 'secret', 'sub']);
  assert.deepEqual(await nodes.listTrash(alice), []);
});

test('restore by non-owner is 404', async () => {
  const { nodes, alice, bob } = await shared();
  await nodes.setPeople(alice, 'team', 'bob', 'admin');
  const { trashId } = await nodes.remove(alice, 'team/open');
  await assert.rejects(nodes.restore(bob, trashId), is404);
  await assert.rejects(nodes.restore(bob, 'f'.repeat(32)), is404);
  await assert.rejects(nodes.restore(bob, '../x'), is404);
});

test('listChildren omits invisible children and never reveals their count', async () => {
  const { nodes, alice, junior } = await shared();
  for (let i = 0; i < 5; i++) await nodes.createRepo(alice, 'team', 'hidden' + i, 'private');
  const kids = await nodes.listChildren(junior, 'team');
  assert.deepEqual(kids.map((k) => k.name), ['open']);
  assert.ok(Array.isArray(kids));
  const json = JSON.stringify(kids);
  assert.ok(!/hidden|secret|count|total|more/i.test(json), json);
  assert.ok(!('people' in kids[0]), 'listChildren must not leak people');
  // same result shape as a folder that really has one child
  await nodes.createFolder(alice, '', 'solo', 'private');
  await nodes.setPeople(alice, 'solo', 'junior', 'read');
  await nodes.createRepo(alice, 'solo', 'open');
  const solo = await nodes.listChildren(junior, 'solo');
  assert.deepEqual(Object.keys(solo[0]).sort(), Object.keys(kids[0]).sort());
  assert.equal(solo.length, kids.length);
});

test('duplicate Alice/alice sibling refused', async () => {
  const { nodes, alice } = await shared();
  await nodes.createRepo(alice, 'team', 'Alice');
  await assert.rejects(nodes.createRepo(alice, 'team', 'alice'), status(409));
  await assert.rejects(nodes.createFolder(alice, 'team', 'ALICE'), status(409));
  await assert.rejects(nodes.createFolder(alice, '', 'TEAM'), status(409));
});

test('quota refuses charge over cap', async () => {
  const { nodes, kv, alice } = await shared();
  const { node } = await nodes.resolve(alice, 'team/open');
  const other = (await nodes.createRepo(alice, 'team', 'other')).id;
  await nodes.chargeBytes('alice', 600, node.id);
  await assert.rejects(nodes.chargeBytes('alice', 401, other), status(413));
  await nodes.chargeBytes('alice', 400, other);
  assert.equal((await kv.get('owner:alice')).value.bytes, 1000);
  assert.equal(await nodes.refundBytes('alice', 500, other), 400); // never more than that repo was charged
  assert.equal((await kv.get('owner:alice')).value.bytes, 600);
  assert.equal((await nodes.resolve(alice, 'team/open')).node.bytes, 600);
  for (const bad of [-1, 1.5, NaN, Infinity, '5']) await assert.rejects(nodes.chargeBytes('alice', bad, node.id), status(400));
});

test('chargeBytes charges the repo owner, not the name passed in, and refuses missing or trashed repos', async () => {
  const { nodes, kv, alice, bob } = await shared();
  await nodes.setPeople(alice, 'team', 'bob', 'write');
  const bobs = (await nodes.createRepo(bob, 'team', 'bobs')).id;
  await nodes.chargeBytes('alice', 10, bobs); // name ignored: bob owns the repo
  assert.equal((await kv.get('owner:bob')).value.bytes, 10);
  assert.equal((await kv.get('owner:alice'))?.value.bytes ?? 0, 0);
  const folder = (await nodes.resolve(alice, 'team')).node.id;
  await assert.rejects(nodes.chargeBytes('alice', 1, folder), is404); // not a repo
  await assert.rejects(nodes.chargeBytes('alice', 1, 'f'.repeat(32)), is404);
  await assert.rejects(nodes.chargeBytes('alice', 1, undefined), is404);
  await nodes.remove(alice, 'team'); // repo is now inside trash
  await assert.rejects(nodes.chargeBytes('bob', 1, bobs), is404);
  assert.equal((await kv.get('owner:bob')).value.bytes, 10);
});

test('identical 404 for missing and no access, on reads and mutations', async () => {
  const { nodes, stranger } = await shared();
  const errs = [];
  for (const p of ['team/secret', 'team/nothing', 'nope']) {
    for (const fn of [() => nodes.resolve(stranger, p), () => nodes.listChildren(stranger, p), () => nodes.setVisibility(stranger, p, 'public'),
      () => nodes.setPeople(stranger, p, 'stranger', 'admin'), () => nodes.remove(stranger, p), () => nodes.move(stranger, p, 'stranger'),
      () => nodes.createRepo(stranger, p, 'x')]) {
      try { await fn(); assert.fail('should throw'); } catch (e) { errs.push([e.status, e.message, e.constructor.name]); }
    }
  }
  for (const e of errs) assert.deepEqual(e, [404, 'not found', 'HttpError']);
});

test('usernames and top-level folders share one namespace', async () => {
  const { kv, nodes, alice, bob } = await setup();
  await assert.rejects(nodes.createFolder(alice, '', 'Bob'), status(409)); // user exists
  await assert.rejects(nodes.createRepo(alice, '', 'bob'), status(409));
  await nodes.createFolder(alice, '', 'Acme');
  await kv.put('user:acme', { name: 'acme' }); // a sign-up racing the folder
  await assert.rejects(nodes.ensureSpace('acme'), status(409));
  // signup flow: accounts.onSignup = ensureSpace, a taken name rolls the account back
  const accounts = createAccounts(kv, { onSignup: (n) => nodes.ensureSpace(n) });
  await nodes.createFolder(bob, '', 'zeta');
  await assert.rejects(accounts.signup('Zeta', '198.51.100.7'), status(409));
  assert.equal(await kv.get('user:zeta'), null);
  await accounts.signup('Carla', '198.51.100.7');
  const r = await nodes.resolve({ name: 'carla' }, 'carla');
  assert.equal(r.level, 'admin');
  assert.equal(r.node.visibility, 'public');
  assert.equal(r.repoId, r.node.id);
  assert.equal((await nodes.resolve(alice, 'Carla')).level, 'read', 'a personal space is public, so a project in it can be made public');
  // idempotent
  const a = await nodes.ensureSpace('Carla');
  assert.equal(a.id, r.node.id);
  // reserved words only at the top level
  await assert.rejects(nodes.createFolder(alice, '', 'docs'), status(400));
  await nodes.createFolder(alice, 'alice', 'docs');
});

test("'deployer' is refused everywhere", async () => {
  const { nodes, alice } = await shared();
  await assert.rejects(nodes.setPeople(alice, 'team', 'deployer', 'read'), status(400));
  await assert.rejects(nodes.setPeople(alice, 'team', 'DePloyer', 'admin'), status(400));
  await assert.rejects(nodes.ensureSpace('Deployer'), status(400));
  await assert.rejects(nodes.createFolder(alice, '', 'deployer'), status(400));
  await assert.rejects(nodes.createFolder({ name: 'deployer', deployer: true }, '', 'x'), status(403));
  await assert.rejects(nodes.createRepo({ name: 'deployer', deployer: true }, 'team', 'x'), status(403));
});

test('people rules: existing users only, valid roles, owner stays admin, only admins edit', async () => {
  const { nodes, alice, bob, junior } = await shared();
  await assert.rejects(nodes.setPeople(alice, 'team', 'ghost', 'read'), status(400));
  await assert.rejects(nodes.setPeople(alice, 'team', 'carol', 'owner'), status(400));
  await assert.rejects(nodes.setPeople(alice, 'team', 'a/b', 'read'), status(400));
  await assert.rejects(nodes.setPeople(alice, 'team', 'alice', 'read'), status(400)); // owner
  await assert.rejects(nodes.setPeople(alice, 'team', 'ALICE', null), status(400));
  await assert.rejects(nodes.setPeople(bob, 'team', 'carol', 'read'), status(403)); // write is not admin
  await assert.rejects(nodes.setPeople(junior, 'team', 'carol', 'read'), status(403));
  await nodes.setPeople(alice, 'team', 'bob', 'admin');
  await nodes.setPeople(bob, 'team', 'carol', 'admin'); // an admin can grant up to admin
  await nodes.setPeople(bob, 'team', 'junior', null);
  assert.equal(await level(nodes, junior, 'team'), 'none');
  assert.equal(await level(nodes, alice, 'team'), 'admin');
  await nodes.setPeople(bob, 'team', 'Carol', 'read'); // case-insensitive, replaces the entry
  const { node } = await nodes.resolve(alice, 'team');
  assert.deepEqual(node.people, { bob: 'admin', carol: 'read' });
});

test('only admins change visibility; public needs no private ancestor; top-level is never inherit', async () => {
  const { nodes, alice, bob } = await shared();
  await assert.rejects(nodes.setVisibility(bob, 'team/open', 'private'), status(403));
  await assert.rejects(nodes.setVisibility(alice, 'team/open', 'loud'), status(400));
  await assert.rejects(nodes.setVisibility(alice, 'team/open', 'public'), status(409));
  await nodes.setVisibility(alice, 'team', 'inherit');
  assert.equal((await nodes.resolve(alice, 'team')).node.visibility, 'private');
  await nodes.createFolder(alice, '', 'top2', 'inherit');
  assert.equal((await nodes.resolve(alice, 'top2')).node.visibility, 'private');
  await nodes.setVisibility(alice, 'team', 'public');
  await nodes.setVisibility(alice, 'team/open', 'public');
  assert.equal(await level(nodes, null, 'team/open'), 'read');
  await assert.rejects(nodes.resolve(null, 'team/secret'), is404); // explicit private stays private
});

test('move: needs admin on source and write on destination, refuses own descendant, collisions and depth', async () => {
  const { nodes, alice, bob } = await shared();
  await nodes.createFolder(alice, 'team', 'a');
  await nodes.createFolder(alice, 'team/a', 'b');
  await assert.rejects(nodes.move(alice, 'team/a', 'team/a/b'), status(400));
  await assert.rejects(nodes.move(alice, 'team/a', 'team/a'), status(400));
  await assert.rejects(nodes.move(alice, 'team', 'team/a/b'), status(400));
  await assert.rejects(nodes.move(alice, 'team/open', 'team/secret'), status(400)); // repo is not a folder
  await assert.rejects(nodes.move(bob, 'team/open', 'bob'), status(403)); // bob only has write on source
  await nodes.createFolder(bob, '', 'bobs', 'private');
  await assert.rejects(nodes.move(alice, 'team/open', 'bobs'), is404); // alice cannot see bobs
  await nodes.setPeople(bob, 'bobs', 'alice', 'read');
  await assert.rejects(nodes.move(alice, 'team/open', 'bobs'), status(403));
  await nodes.setPeople(bob, 'bobs', 'alice', 'write');
  await nodes.createRepo(bob, 'bobs', 'OPEN');
  await assert.rejects(nodes.move(alice, 'team/open', 'bobs'), status(409)); // name collision
  await nodes.move(alice, 'team/a', 'bobs');
  assert.equal(await level(nodes, alice, 'bobs/a/b'), 'admin');
  await assert.rejects(nodes.resolve(alice, 'team/a/b'), is404);
  await assert.rejects(nodes.move(alice, 'alice', 'bobs'), status(400)); // personal space
  // depth: 7 folders deep + 2-level subtree > 8
  let p = 'alice';
  for (let i = 0; i < 6; i++) { await nodes.createFolder(alice, p, 'd' + i); p += '/d' + i; }
  await assert.rejects(nodes.createFolder(alice, p + '/d6', 'x'), is404); // missing
  await nodes.createFolder(alice, p, 'd6');
  await assert.rejects(nodes.createFolder(alice, p + '/d6', 'x'), status(400)); // would be 9 deep
  await assert.rejects(nodes.move(alice, 'bobs/a', p), status(400));
});

test('making a folder public never exposes its private children', async () => {
  const { nodes, alice, stranger } = await shared();
  await nodes.setVisibility(alice, 'team', 'public');
  assert.equal(await level(nodes, stranger, 'team'), 'read');
  assert.equal(await level(nodes, stranger, 'team/open'), 'read');
  await assert.rejects(nodes.resolve(stranger, 'team/secret'), is404);
  assert.deepEqual((await nodes.listChildren(null, 'team')).map((c) => c.name), ['open']);
});

test('restore collision and restore into a folder that turned private', async () => {
  const { nodes, alice } = await shared();
  const { trashId } = await nodes.remove(alice, 'team/open');
  await nodes.createRepo(alice, 'team', 'Open');
  await assert.rejects(nodes.restore(alice, trashId), status(409));
  await nodes.remove(alice, 'team/Open');
  await nodes.restore(alice, trashId);
  assert.equal(await level(nodes, alice, 'team/open'), 'admin');
  // top-level
  const t2 = await nodes.remove(alice, 'team');
  await nodes.createFolder(alice, '', 'TEAM');
  await assert.rejects(nodes.restore(alice, t2.trashId), status(409));
  // public subtree may not come back under a now-private folder
  await nodes.createFolder(alice, '', 'pub', 'public');
  await nodes.createRepo(alice, 'pub', 'site', 'public');
  const t3 = await nodes.remove(alice, 'pub/site');
  await nodes.setVisibility(alice, 'pub', 'private');
  await assert.rejects(nodes.restore(alice, t3.trashId), status(409));
});

test('purgeExpired hard-deletes expired subtrees and reports repo ids', async () => {
  let clock = 1_000_000;
  const purged = [];
  const s = await setup({ now: () => clock, trashDays: 1, onPurge: async (ids) => { purged.push(...ids); } });
  const { nodes, kv, alice } = s;
  await nodes.createFolder(alice, '', 'gone');
  const r1 = await nodes.createRepo(alice, 'gone', 'r1');
  await nodes.createFolder(alice, 'gone', 'f');
  const r2 = await nodes.createRepo(alice, 'gone/f', 'r2');
  await nodes.chargeBytes('alice', 300, r1.id);
  const before = (await kv.get('owner:alice')).value;
  const { trashId } = await nodes.remove(alice, 'gone');
  assert.deepEqual(await nodes.purgeExpired(clock + 1000), []);
  clock += 2 * 86400000;
  const ids = await nodes.purgeExpired(clock);
  assert.deepEqual(ids.sort(), [r1.id, r2.id].sort());
  assert.deepEqual(purged.sort(), ids);
  assert.equal(await kv.get('node:' + r1.id), null);
  assert.equal(await kv.get('trash:' + trashId), null);
  await assert.rejects(nodes.restore(alice, trashId), is404);
  const after = (await kv.get('owner:alice')).value;
  assert.equal(after.bytes, before.bytes - 300);
  assert.equal(after.nodes, before.nodes - 4);
  assert.equal(after.top, before.top - 1);
  await nodes.createFolder(alice, '', 'gone'); // name is free again
});

test('per-user caps on top-level folders and nodes', async () => {
  const { nodes, alice, bob } = await setup({ maxTopFolders: 3, maxNodes: 5 });
  assert.equal(MAX_TOP_FOLDERS, 20);
  assert.equal(MAX_NODES, 200);
  for (let i = 0; i < 3; i++) await nodes.createFolder(alice, '', 'a' + i);
  await assert.rejects(nodes.createFolder(alice, '', 'a3'), status(403));
  await assert.rejects(nodes.createRepo(alice, '', 'a3'), status(403));
  await nodes.createRepo(alice, 'a0', 'r0');
  await nodes.createRepo(alice, 'alice', 'r1');
  await assert.rejects(nodes.createRepo(alice, 'a0', 'r2'), status(403));
  await nodes.createFolder(bob, '', 'b0'); // per user
  // a refused create leaves no trace
  await assert.rejects(nodes.resolve(alice, 'a0/r2'), is404);
});

test('concurrent createRepo of the same name: exactly one wins', async () => {
  const { nodes, alice } = await shared();
  const res = await Promise.allSettled(Array.from({ length: 8 }, () => nodes.createRepo(alice, 'team', 'race')));
  const won = res.filter((r) => r.status === 'fulfilled');
  assert.equal(won.length, 1);
  for (const r of res) if (r.status === 'rejected') assert.equal(r.reason.status, 409);
  const kids = (await nodes.listChildren(alice, 'team')).filter((c) => c.name === 'race');
  assert.equal(kids.length, 1);
  assert.equal((await nodes.resolve(alice, 'team/race')).node.id, won[0].value.id);
  // top level too
  const top = await Promise.allSettled(Array.from({ length: 5 }, () => nodes.createFolder(alice, '', 'toprace')));
  assert.equal(top.filter((r) => r.status === 'fulfilled').length, 1);
});

test('concurrent setPeople does not lose updates', async () => {
  const { nodes, alice } = await shared();
  const who = ['carol', 'dave', 'erin', 'frank', 'gina'];
  const res = await Promise.allSettled(who.map((w) => nodes.setPeople(alice, 'team/open', w, 'read')));
  const { node } = await nodes.resolve(alice, 'team/open');
  who.forEach((w, i) => { if (res[i].status === 'fulfilled') assert.equal(node.people[w], 'read'); else assert.equal(res[i].reason.status, 409); });
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, who.length);
});

test('resolve strips people below admin and hides ancestors the caller cannot see', async () => {
  const { nodes, alice, bob, junior, outsider } = await shared();
  const j = await nodes.resolve(junior, 'team/open');
  assert.equal(j.level, 'read');
  for (const n of j.chain) assert.ok(!('people' in n), JSON.stringify(n));
  assert.equal((await nodes.resolve(bob, 'team')).node.people, undefined); // write is not admin
  assert.deepEqual((await nodes.resolve(alice, 'team')).node.people, { bob: 'write', junior: 'read' });
  await nodes.setPeople(alice, 'team/secret', 'outsider', 'read');
  const o = await nodes.resolve(outsider, 'team/secret');
  assert.deepEqual(o.chain[0], { name: 'team', kind: 'folder' }); // no owner, people, id or visibility
  assert.ok(!('people' in o.node));
  // mutating the returned view does not touch stored data
  const a = await nodes.resolve(alice, 'team');
  a.node.people.mallory = 'admin';
  assert.equal(await level(nodes, { name: 'mallory' }, 'team'), 'none');
});

test('listChildren entries are only {name, kind, visibility, level}', async () => {
  const { nodes, alice, junior } = await shared();
  for (const who of [alice, junior]) {
    for (const e of await nodes.listChildren(who, 'team')) assert.ok(Object.keys(e).every((k) => ['kind', 'level', 'name', 'visibility', 'owner'].includes(k)), 'no people or ids');
  }
});

test('listRoots shows own space, owned and shared top-level items only', async () => {
  const { nodes, alice, bob, junior, stranger } = await shared();
  await nodes.createFolder(bob, '', 'bobtop');
  const names = async (p) => (await nodes.listRoots(p)).items.map((e) => e.path);
  assert.deepEqual(await names(alice), ['alice', 'team']);
  assert.deepEqual(await names(junior), ['junior', 'team']);
  assert.deepEqual(await names(bob), ['bob', 'bobtop', 'team']);
  assert.deepEqual(await names(stranger), ['stranger']);
  assert.deepEqual(await nodes.listRoots(null), { items: [], truncated: false });
  for (const e of (await nodes.listRoots(junior)).items) assert.ok(Object.keys(e).every((k) => ['kind', 'level', 'name', 'path', 'space', 'visibility'].includes(k)), 'entries carry no people, owner or id');
  const { trashId } = await nodes.remove(alice, 'team');
  assert.deepEqual(await names(junior), ['junior']);
  await nodes.restore(alice, trashId);
  assert.deepEqual(await names(junior), ['junior', 'team']);
  await nodes.createFolder(alice, '', 'moveme');
  await nodes.move(alice, 'moveme', 'team');
  assert.deepEqual(await names(alice), ['alice', 'team']);
});

test('sharedWithMe lists shares at any depth, follows removal, and stale ids never grant', async () => {
  const { nodes, kv, alice, bob, junior } = await shared();
  const paths = async (p) => (await nodes.sharedWithMe(p)).items.map((e) => e.path);
  assert.deepEqual(await paths(bob), ['team', 'team/secret']);
  assert.deepEqual(await paths(junior), ['team']);
  assert.deepEqual(await paths(alice), []);
  assert.deepEqual(await nodes.sharedWithMe(null), { items: [], truncated: false });
  await nodes.setPeople(alice, 'team/secret', 'bob', null);
  assert.deepEqual(await paths(bob), ['team']);
  await nodes.move(alice, 'team/open', 'alice');
  await nodes.setPeople(alice, 'alice/open', 'junior', 'write');
  assert.deepEqual(await paths(junior), ['alice/open', 'team']);
  // a forged/stale index entry pointing at a hidden repo is skipped
  const secret = (await nodes.resolve(alice, 'team/secret')).node.id;
  const cur = await kv.get('member:junior');
  await kv.put('member:junior', [...cur.value, secret, 'f'.repeat(32), '../x']);
  assert.deepEqual(await paths(junior), ['alice/open', 'team']);
  // trashed items disappear and come back
  const { trashId } = await nodes.remove(alice, 'alice/open');
  assert.deepEqual(await paths(junior), ['team']);
  await nodes.restore(alice, trashId);
  assert.deepEqual(await paths(junior), ['alice/open', 'team']);
});

test('member index: purge cleans it and a full index is pruned of stale ids', async () => {
  let clock = 1_000_000;
  const { nodes, kv, alice, bob } = await setup({ now: () => clock, trashDays: 1 });
  await nodes.createFolder(alice, '', 'x');
  await nodes.setPeople(alice, 'x', 'bob', 'read');
  const id = (await nodes.resolve(alice, 'x')).node.id;
  assert.deepEqual((await kv.get('member:bob')).value, [id]);
  assert.ok((await kv.get('roots:alice')).value.includes(id));
  await nodes.remove(alice, 'x');
  clock += 2 * 86400000;
  await nodes.purgeExpired(clock);
  assert.deepEqual((await kv.get('member:bob')).value, []);
  assert.ok(!(await kv.get('roots:alice')).value.includes(id));
  await kv.put('member:bob', Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(32, '0')));
  await nodes.createFolder(alice, '', 'y');
  await nodes.setPeople(alice, 'y', 'bob', 'read');
  assert.deepEqual((await nodes.sharedWithMe(bob)).items.map((e) => e.path), ['y']);
  assert.equal((await kv.get('member:bob')).value.length, 1);
});

test('racing moves, creates and restores into one folder: exactly one name wins', async () => {
  for (let round = 0; round < 5; round++) {
    const { nodes, alice } = await shared();
    for (const f of ['s1', 's2', 's3']) { await nodes.createFolder(alice, 'alice', f); await nodes.createRepo(alice, 'alice/' + f, 'dup'); }
    await nodes.createRepo(alice, 'alice', 'gone');
    await nodes.createFolder(alice, 'alice', 'tmp');
    await nodes.move(alice, 'alice/gone', 'alice/tmp');
    await nodes.createRepo(alice, 'alice/tmp', 'Dup');
    const { trashId } = await nodes.remove(alice, 'alice/tmp/Dup');
    await nodes.move(alice, 'alice/tmp/gone', 'alice');
    // restore target is alice/tmp; make the race happen in alice/tmp
    const ops = [
      nodes.move(alice, 'alice/s1/dup', 'alice/tmp'),
      nodes.move(alice, 'alice/s2/dup', 'alice/tmp'),
      nodes.createRepo(alice, 'alice/tmp', 'DUP'),
      nodes.restore(alice, trashId),
      nodes.move(alice, 'alice/s3/dup', 'alice/tmp'),
    ];
    const res = await Promise.allSettled(ops);
    for (const r of res) if (r.status === 'rejected') assert.equal(r.reason.status, 409, r.reason.message);
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(res.map((r) => r.status)));
    const kids = (await nodes.listChildren(alice, 'alice/tmp')).filter((c) => c.name.toLowerCase() === 'dup');
    assert.equal(kids.length, 1);
    await nodes.resolve(alice, 'alice/tmp/dup');
  }
  // moves only (the memory KV schedules deterministically, so above the fastest op always wins)
  const { nodes, alice } = await shared();
  for (const f of ['m1', 'm2', 'm3', 'm4']) { await nodes.createFolder(alice, 'alice', f); await nodes.createRepo(alice, 'alice/' + f, 'dup'); }
  await nodes.createFolder(alice, 'alice', 'dst');
  const res = await Promise.allSettled(['m1', 'm2', 'm3', 'm4'].map((f) => nodes.move(alice, `alice/${f}/dup`, 'alice/dst')));
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  for (const r of res) if (r.status === 'rejected') assert.equal(r.reason.message, 'that name is taken here');
  assert.equal((await nodes.listChildren(alice, 'alice/dst')).length, 1);
  // the losers are still where they were
  assert.equal((await Promise.all(['m1', 'm2', 'm3', 'm4'].map((f) => nodes.listChildren(alice, 'alice/' + f)))).flat().length, 3);
});

test('racing top-level restore and create: exactly one wins', async () => {
  for (let round = 0; round < 5; round++) {
    const { nodes, alice, bob } = await setup();
    await nodes.createFolder(alice, '', 'acme');
    const { trashId } = await nodes.remove(alice, 'acme');
    const res = await Promise.allSettled([nodes.restore(alice, trashId), nodes.createFolder(bob, '', 'ACME'), nodes.createRepo(alice, '', 'Acme')]);
    for (const r of res) if (r.status === 'rejected') assert.equal(r.reason.status, 409, r.reason.message);
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
    const roots = [...(await nodes.listRoots(alice)).items, ...(await nodes.listRoots(bob)).items].filter((e) => e.path.toLowerCase() === 'acme');
    assert.equal(roots.length, 1);
  }
});

// ---- Fix round 1 regressions (reviewer repros x1.mjs / x2.mjs) ----

test('two concurrent removes keep the trash entry', async () => {
  const { kv, nodes, alice } = await setup();
  const { id } = await nodes.createRepo(alice, 'alice', 'r');
  const rs = await Promise.allSettled([nodes.remove(alice, 'alice/r'), nodes.remove(alice, 'alice/r')]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(await kv.list('trash:'), ['trash:' + id]);
  assert.deepEqual((await nodes.listTrash(alice)).map((t) => t.trashId), [id]);
  await nodes.restore(alice, id);
  assert.equal(await level(nodes, alice, 'alice/r'), 'admin');
});

test('a people-admin who is not an owner cannot move or delete (exploit regression)', async () => {
  const { nodes, dave, bob, carol } = await setup();
  await nodes.createRepo(dave, '', 'daverepo');
  await nodes.setPeople(dave, 'daverepo', 'bob', 'admin');
  await assert.rejects(nodes.move(bob, 'daverepo', 'bob'), status(403));
  await assert.rejects(nodes.remove(bob, 'daverepo'), status(403));
  // bob may still edit people and visibility
  await nodes.setPeople(bob, 'daverepo', 'carol', 'read');
  await nodes.setVisibility(bob, 'daverepo', 'private');
  assert.deepEqual((await nodes.listRoots(dave)).items.map((e) => e.path), ['dave', 'daverepo']);
  assert.equal(await level(nodes, carol, 'daverepo'), 'read');
});

test('an ancestor owner may delete and restore a member\'s item; both see it in trash', async () => {
  const { nodes, alice, bob } = await shared();
  await nodes.createRepo(bob, 'team', 'bobs');
  const { trashId } = await nodes.remove(alice, 'team/bobs');
  assert.deepEqual((await nodes.listTrash(alice)).map((t) => t.path), ['team/bobs']);
  assert.deepEqual((await nodes.listTrash(bob)).map((t) => t.path), ['team/bobs']);
  await nodes.restore(alice, trashId);
  const again = await nodes.remove(bob, 'team/bobs'); // item owner
  await nodes.restore(bob, again.trashId);
  assert.deepEqual(await nodes.listTrash(alice), []);
  assert.deepEqual(await nodes.listTrash(bob), []);
});

test('purge never gets stuck: a failing entry is retried later and onPurge still hears what was deleted', async () => {
  let clock = 1_000_000;
  const heard = [];
  const kv = memoryKV();
  let failKey = null;
  const flaky = { ...kv, async delete(key, o) { if (key === failKey) { failKey = null; throw new Error('storage hiccup'); } return kv.delete(key, o); } };
  const nodes = createNodes(flaky, { now: () => clock, trashDays: 1, maxSubtree: 3, onPurge: async (ids) => heard.push(...ids) });
  await kv.put('user:alice', { name: 'alice' });
  await nodes.ensureSpace('alice');
  const alice = { name: 'alice' };
  await nodes.createFolder(alice, 'alice', 'big');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await nodes.createRepo(alice, 'alice/big', 'r' + i)).id);
  const small = (await nodes.createRepo(alice, 'alice', 'small')).id;
  const big = await nodes.remove(alice, 'alice/big');
  // a subtree larger than maxSubtree cannot be restored: clean 413, nothing changed
  await assert.rejects(nodes.restore(alice, big.trashId), status(413));
  await assert.rejects(nodes.resolve(alice, 'alice/big'), is404);
  assert.equal((await nodes.listTrash(alice)).length, 1);
  await nodes.remove(alice, 'alice/small');
  clock += 2 * 86400000;
  failKey = 'node:' + ids[2]; // one hard delete fails mid-subtree
  const first = await nodes.purgeExpired(clock);
  assert.ok(first.includes(small), 'the other entry is still purged');
  assert.ok(!first.includes(ids[2]), 'the failed node is not reported');
  assert.deepEqual(heard.sort(), [...first].sort());
  const second = await nodes.purgeExpired(clock);
  assert.ok(second.includes(ids[2]), 'retried on the next run');
  assert.deepEqual([...first, ...second].sort(), [...ids, small].sort()); // everything purged exactly once
  assert.deepEqual(await kv.list('trash:'), []);
  assert.deepEqual(heard.sort(), [...ids, small].sort());
  assert.equal((await kv.get('owner:alice')).value.nodes, 0);
});

test('a full member index never blocks a share or reveals counts', async () => {
  const { nodes, kv, alice, bob, carol } = await setup();
  const { id } = await nodes.createRepo(bob, 'bob', 'x');
  await nodes.setPeople(bob, 'bob/x', 'carol', 'read');
  await kv.put('member:carol', Array(500).fill(id)); // full of valid entries, nothing to prune
  await nodes.createRepo(alice, 'alice', 'real');
  const r = await nodes.setPeople(alice, 'alice/real', 'carol', 'read');
  assert.deepEqual(r.people, { carol: 'read' });
  assert.equal(await level(nodes, carol, 'alice/real'), 'read'); // access is unaffected; only the listing hint is skipped
  assert.equal((await kv.get('member:carol')).value.length, 500);
});

test('restore applies the safer default: an inherit item that was private is not published', async () => {
  const { nodes, alice } = await setup();
  await nodes.createFolder(alice, '', 'f', 'private');
  await nodes.createRepo(alice, 'f', 'secret');
  const { trashId } = await nodes.remove(alice, 'f/secret');
  await nodes.setVisibility(alice, 'f', 'public');
  await nodes.restore(alice, trashId);
  await assert.rejects(nodes.resolve(null, 'f/secret'), is404);
  assert.equal((await nodes.resolve(alice, 'f/secret')).node.visibility, 'private');
  // an inherit item that was already public comes back as inherit
  await nodes.createRepo(alice, 'f', 'open');
  const t2 = await nodes.remove(alice, 'f/open');
  await nodes.restore(alice, t2.trashId);
  assert.equal((await nodes.resolve(null, 'f/open')).level, 'read');
});

test('cost caps: folder children, listing truncation', async () => {
  const { nodes, kv, alice, bob } = await setup({ maxNodes: 1000 });
  await nodes.createFolder(alice, 'alice', 'full');
  const fid = (await nodes.resolve(alice, 'alice/full')).node.id;
  await kv.put('children:' + fid, Array.from({ length: 1000 }, (_, i) => ({ id: i.toString(16).padStart(32, '0'), name: 'n' + i })));
  await assert.rejects(nodes.createRepo(alice, 'alice/full', 'one-more'), status(413));
  for (let i = 0; i < 101; i++) {
    const p = (await nodes.createRepo(alice, 'alice', 's' + i)).path;
    await nodes.setPeople(alice, p, 'bob', 'read');
  }
  const shared = await nodes.sharedWithMe(bob);
  assert.equal(shared.items.length, 100);
  assert.equal(shared.truncated, true);
  assert.equal((await nodes.listRoots(bob)).truncated, false);
});

// ---- Fix round 2 regressions (probe d1.mjs) ----

test('two concurrent purge runs refund a subtree exactly once', async () => {
  const { kv, nodes, alice } = await setup({ accountCapBytes: 1e9 });
  const r1 = await nodes.createRepo(alice, 'alice', 'big');
  const r2 = await nodes.createRepo(alice, 'alice', 'keep');
  await nodes.chargeBytes(0, 1000, r1.id);
  await nodes.chargeBytes(0, 1000, r2.id);
  await nodes.remove(alice, 'alice/big');
  const far = Date.now() + 1e12;
  const res = await Promise.all([nodes.purgeExpired(far), nodes.purgeExpired(far), nodes.purgeExpired(far)]);
  assert.deepEqual(res.flat(), [r1.id]); // exactly one run deleted it
  assert.deepEqual((await kv.get('owner:alice')).value, { bytes: 1000, nodes: 1, top: 0 });
  await nodes.purgeExpired(far);
  assert.deepEqual((await kv.get('owner:alice')).value, { bytes: 1000, nodes: 1, top: 0 });
});

test('a crash between node delete and refund never yields free quota or negative usage', async () => {
  const kv = memoryKV();
  let crashOn = null; // throw on the next write of this key
  const flaky = { ...kv, async put(key, v, o) { if (key === crashOn) { crashOn = null; throw new Error('crash'); } return kv.put(key, v, o); } };
  const heard = [];
  const nodes = createNodes(flaky, { accountCapBytes: 1e9, onPurge: async (ids) => heard.push(...ids) });
  await kv.put('user:alice', { name: 'alice' });
  await nodes.ensureSpace('alice');
  const alice = { name: 'alice' };
  const keep = await nodes.createRepo(alice, 'alice', 'keep');
  await nodes.chargeBytes(0, 1000, keep.id);
  await nodes.createFolder(alice, 'alice', 'f');
  const ids = [];
  for (let i = 0; i < 3; i++) { const r = await nodes.createRepo(alice, 'alice/f', 'r' + i); ids.push(r.id); await nodes.chargeBytes(0, 100, r.id); }
  await nodes.remove(alice, 'alice/f');
  const far = Date.now() + 1e12;
  crashOn = 'owner:alice'; // the first refund write fails right after its node was deleted
  const first = await nodes.purgeExpired(far);
  assert.equal(first.length, 1); // that node was deleted (and is reported) even though its refund was lost
  const u1 = (await kv.get('owner:alice')).value;
  assert.deepEqual(u1, { bytes: 1300, nodes: 5, top: 0 }); // nothing refunded yet: costs quota, never grants it
  const second = await nodes.purgeExpired(far);
  assert.deepEqual([...first, ...second].sort(), [...ids].sort());
  assert.deepEqual(heard.sort(), [...ids].sort());
  const u2 = (await kv.get('owner:alice')).value;
  // live usage is 1000 B / 1 node; the crashed node's 100 B + 1 node stay charged (lost refund), never below live usage
  assert.deepEqual(u2, { bytes: 1100, nodes: 2, top: 0 });
  assert.deepEqual(await kv.list('trash:'), []);
  await nodes.purgeExpired(far);
  assert.deepEqual((await kv.get('owner:alice')).value, u2);
});

test('restore and purge exclude each other; a dead purge claim is taken over', async () => {
  let clock = 1_000_000;
  const { kv, nodes, alice } = await setup({ now: () => clock, trashDays: 1 });
  await nodes.createFolder(alice, 'alice', 'f');
  for (let i = 0; i < 4; i++) await nodes.createRepo(alice, 'alice/f', 'r' + i);
  const g = await nodes.remove(alice, 'alice/f');
  clock += 2 * 86400000;
  const rs = await Promise.allSettled([nodes.purgeExpired(clock), nodes.restore(alice, g.trashId)]);
  const restored = rs[1].status === 'fulfilled';
  if (restored) {
    assert.equal((await nodes.listChildren(alice, 'alice/f')).length, 4); // whole subtree intact
    assert.deepEqual(rs[0].value, []);
  } else {
    assert.equal(rs[1].reason.status, 409);
    await assert.rejects(nodes.resolve(alice, 'alice/f'), is404);
    assert.equal(rs[0].value.length, 4);
  }
  // a claim left by a run that died: skipped while fresh, taken over once old
  await nodes.createRepo(alice, 'alice', 'z');
  const z = await nodes.remove(alice, 'alice/z');
  clock += 2 * 86400000;
  const cur = await kv.get('trash:' + z.trashId);
  await kv.put('trash:' + z.trashId, { ...cur.value, purging: { marker: 'dead', at: clock } });
  assert.deepEqual(await nodes.purgeExpired(clock), []);
  await assert.rejects(nodes.restore(alice, z.trashId), status(409));
  clock += 11 * 60_000;
  assert.equal((await nodes.purgeExpired(clock)).length, 1);
});

// ---- Fix round 3 regressions (probes f3.mjs / f4.mjs) ----

// KV whose put/delete can be made to throw (before applying) for chosen keys.
function faultyKV() {
  const raw = memoryKV();
  const f = { fail: null };
  const kv = {
    get: (k) => raw.get(k), list: (p) => raw.list(p),
    put: async (k, v, o) => { if (f.fail && f.fail('put', k)) throw new Error('boom'); return raw.put(k, v, o); },
    delete: async (k, o) => { if (f.fail && f.fail('delete', k)) throw new Error('boom'); return raw.delete(k, o); },
  };
  return { raw, kv, f };
}

test('restore failing inside relink is undone and a retry succeeds (f3 A)', async () => {
  const { raw, kv, f } = faultyKV();
  const nodes = createNodes(kv, { accountCapBytes: 1e9 });
  const alice = { name: 'alice' };
  await raw.put('user:alice', {});
  await nodes.ensureSpace('alice');
  await nodes.createFolder(alice, '', 'top');
  await nodes.createFolder(alice, 'top', 'g');
  await nodes.createRepo(alice, 'top/g', 'r');
  const g = await nodes.remove(alice, 'top');
  let n = 0;
  f.fail = (op, k) => op === 'put' && k.startsWith('path:top/g') && n++ === 0;
  await assert.rejects(nodes.restore(alice, g.trashId), /boom/);
  f.fail = null;
  const t = (await raw.get('trash:' + g.trashId)).value;
  assert.ok(!t.restoring, 'claim released');
  assert.ok((await raw.get('node:' + g.trashId)).value.deleted, 'back in trash');
  assert.equal(await nodes.getChain('top'), null);
  await nodes.restore(alice, g.trashId);
  assert.equal(await level(nodes, alice, 'top/g/r'), 'admin');
  assert.equal(await raw.get('trash:' + g.trashId), null);
});

test('a failed restore whose entry write fails never strands a deleted node (f3 B, f4)', async () => {
  const { raw, kv, f } = faultyKV();
  const nodes = createNodes(kv, { accountCapBytes: 1e9 });
  const alice = { name: 'alice' };
  await raw.put('user:alice', {});
  await nodes.ensureSpace('alice');
  await nodes.createFolder(alice, 'alice', 'p');
  const r = await nodes.createRepo(alice, 'alice/p', 'x');
  await nodes.chargeBytes(0, 50, r.id);
  const g = await nodes.remove(alice, 'alice/p/x');
  await nodes.createRepo(alice, 'alice/p', 'x'); // name now taken -> restore will fail with 409
  // (1) every trash write fails: the claim cannot even be taken, nothing changes
  f.fail = (op, k) => k.startsWith('trash:');
  await assert.rejects(nodes.restore(alice, g.trashId));
  // (2) only the release write fails: the claim stays, takeover recovers it
  let claimed = false;
  f.fail = (op, k) => { if (!k.startsWith('trash:') || op !== 'put') return false; if (!claimed) { claimed = true; return false; } return true; };
  await assert.rejects(nodes.restore(alice, g.trashId), status(409));
  f.fail = null;
  assert.ok((await raw.get('trash:' + g.trashId)).value.restoring, 'claim left for takeover');
  assert.ok((await raw.get('node:' + g.trashId)).value.deleted);
  await assert.rejects(nodes.restore(alice, g.trashId), status(409)); // live claim
  const purged = await nodes.purgeExpired(Date.now() + 1e12 + 11 * 60_000); // past expiry and past the takeover
  assert.deepEqual(purged, []); // claim still live by the real clock: skipped
  const nodes2 = createNodes(kv, { accountCapBytes: 1e9, now: () => Date.now() + 11 * 60_000 });
  assert.deepEqual(await nodes2.purgeExpired(Date.now() + 1e12), [r.id]);
  assert.equal(await raw.get('node:' + r.id), null);
  assert.deepEqual((await raw.get('owner:alice')).value, { bytes: 0, nodes: 2, top: 0 }); // p + the new x
});

test('restore and purge only drop their own trash hint, never a concurrent remove\'s', async () => {
  const { nodes, kv, alice } = await setup();
  await nodes.createRepo(alice, 'alice', 'r');
  const a = await nodes.remove(alice, 'alice/r');
  await nodes.restore(alice, a.trashId);
  const b = await nodes.remove(alice, 'alice/r'); // new entry, new hint
  assert.equal((await kv.get('trash-of:alice')).value.length, 1);
  assert.deepEqual((await nodes.listTrash(alice)).map((x) => x.trashId), [b.trashId]);
  // an old-token delete (as a late restore of entry a would do) leaves b's hint alone
  const tok = (await kv.get('trash-of:alice')).value[0];
  assert.ok(tok.startsWith(b.trashId + '.'));
});

test('random interleavings with injected failures keep trash and usage consistent', async () => {
  const stats = {};
  for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) {
    const r = rng(seed);
    let clock = 1_000_000;
    const { raw, kv, f } = faultyKV();
    const slow = { ...kv,
      get: async (k) => { if (r() < 0.3) await new Promise(setImmediate); return kv.get(k); },
      put: async (k, v, o) => { if (r() < 0.3) await new Promise(setImmediate); return kv.put(k, v, o); },
      delete: async (k, o) => { if (r() < 0.3) await new Promise(setImmediate); return kv.delete(k, o); } };
    const nodes = createNodes(slow, { accountCapBytes: 1e9, trashDays: 1, now: () => clock });
    const alice = { name: 'alice' };
    await raw.put('user:alice', {});
    await nodes.ensureSpace('alice');
    const paths = [];
    for (const top of ['alice', 'T']) {
      if (top === 'T') await nodes.createFolder(alice, '', 'T');
      for (const fo of ['a', 'b']) {
        await nodes.createFolder(alice, top, fo);
        paths.push(top + '/' + fo);
        for (let i = 0; i < 3; i++) { const x = await nodes.createRepo(alice, `${top}/${fo}`, 'r' + i); paths.push(`${top}/${fo}/r${i}`); await nodes.chargeBytes(0, 10 + i, x.id); }
      }
    }
    paths.push('T');
    const trash = [];
    // writes to anything but usage/user docs fail sometimes
    f.fail = (op, k) => !k.startsWith('owner:') && !k.startsWith('user:') && r() < 0.08;
    const pick = (a) => a[Math.floor(r() * a.length)];
    for (let round = 0; round < 30; round++) {
      const ops = [];
      for (let j = 0; j < 4; j++) {
        const k = Math.floor(r() * 4);
        const tally = (name) => (x) => { stats[name] = (stats[name] || 0) + 1; return x; };
        if (k === 0) ops.push(nodes.remove(alice, pick(paths)).then((x) => trash.push(x.trashId)).then(tally('remove')));
        else if (k === 1 && trash.length) ops.push(nodes.restore(alice, pick(trash)).then(tally('restore')));
        else if (k === 2) ops.push(nodes.purgeExpired(clock).then((ids) => tally('purged')(ids.length && ids)));
        else clock += pick([0, 11 * 60_000, 2 * 86400000]);
      }
      const res = await Promise.allSettled(ops);
      for (const x of res) {
        if (x.status !== 'rejected') continue;
        if (typeof x.reason.status !== 'number') { assert.equal(x.reason.message, 'boom', x.reason.stack); stats.boom = (stats.boom || 0) + 1; }
      }
    }
    // quiesce: no more failures, let dead claims expire, let the janitor undo dead restores
    f.fail = null;
    clock += 11 * 60_000;
    await nodes.purgeExpired(clock - 30 * 86400000); // nothing expires at this t; only dead restores are undone

    const docs = [];
    for (const k of await raw.list('node:')) docs.push((await raw.get(k)).value);
    const usage = (await raw.get('owner:alice'))?.value ?? { bytes: 0, nodes: 0, top: 0 };
    const owned = docs.filter((d) => !d.space);
    assert.ok(usage.bytes >= 0 && usage.nodes >= 0, `seed ${seed}`);
    assert.equal(usage.nodes, owned.length, `seed ${seed} node count`);
    assert.equal(usage.bytes, owned.reduce((s, d) => s + (d.bytes || 0), 0), `seed ${seed} bytes`);
    for (const d of docs) {
      if (d.deleted) assert.ok(await raw.get('trash:' + d.id), `seed ${seed}: deleted node ${d.path} has no trash entry`);
    }
    for (const k of await raw.list('trash:')) assert.ok(!(await raw.get(k)).value.restoring, `seed ${seed}: dead restore claim left`);
    for (const d of docs) {
      const chain = [];
      let cur = d; let ok = true;
      while (cur) { if (cur.deleted) { ok = false; break; } chain.unshift(cur); cur = cur.parent ? docs.find((x) => x.id === cur.parent) : null; if (chain.length > 8) { ok = false; break; } }
      if (!ok || chain[0].parent !== null) continue; // inside trash
      const path = chain.map((x) => x.name).join('/');
      const got = await nodes.getChain(path);
      assert.ok(got && got[got.length - 1].id === d.id, `seed ${seed}: live ${path} not reachable by path`);
    }
    // and everything is still restorable/purgeable afterwards
    clock += 2 * 86400000;
    await nodes.purgeExpired(clock);
    assert.deepEqual(await raw.list('trash:'), [], `seed ${seed}: purge left trash`);
  }
  if (process.env.SHOW_STATS) console.log(JSON.stringify(stats));
  for (const k of ['remove', 'restore', 'purged', 'boom']) assert.ok(stats[k] > 5, `${k} happened ${stats[k] || 0} times ${JSON.stringify(stats)}`);
});

// Seeded PRNG so a failure is reproducible.
function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; }; }

test('random operations never give a stranger access through a closed private node', async () => {
  const succeeded = {};
  let checked = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const r = rng(seed);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const { nodes, kv } = await setup();
    const actors = ['alice', 'bob', 'carol', 'dave'].map((name) => ({ name }));
    const vis = ['public', 'private', 'inherit', undefined];
    const roles = ['read', 'write', 'admin', null];
    const livePaths = async () => {
      const out = [];
      for (const k of await kv.list('node:')) { const n = (await kv.get(k)).value; if (await nodes.getChain(n.path)) out.push(n.path); }
      return out;
    };
    const trash = [];
    for (let i = 0; i < 250; i++) {
      const who = pick(actors);
      const paths = await livePaths();
      const seen = [];
      for (const x of paths) if ((await level(nodes, who, x)) !== 'none') seen.push(x);
      const p = r() < 0.8 ? pick(seen) : pick(paths); // mostly things the actor can touch, sometimes anything
      const q = pick(seen);
      const ops = [
        () => nodes.createFolder(who, pick(['', p]), 'f' + Math.floor(r() * 6), pick(vis)),
        () => nodes.createRepo(who, pick(['', p]), 'r' + Math.floor(r() * 6), pick(vis)),
        () => nodes.move(who, p, r() < 0.8 ? q : pick(paths)),
        () => nodes.setVisibility(who, p, pick(['public', 'private', 'inherit'])),
        () => nodes.setPeople(who, p, pick(actors).name, pick(roles)),
        async () => trash.push((await nodes.remove(who, p)).trashId),
        () => nodes.restore(who, pick(trash) ?? 'f'.repeat(32)),
      ];
      const k = Math.floor(r() * ops.length);
      try { await ops[k](); succeeded[k] = (succeeded[k] || 0) + 1; } catch (e) { if (typeof e.status !== 'number') throw e; }
    }
    const stranger = { name: 'stranger' };
    for (const path of await livePaths()) {
      const chain = await nodes.getChain(path);
      const closed = chain.some((n) => n.visibility === 'private' && Object.keys(n.people).length === 0 && n.owner !== 'stranger');
      const open = chain.every((n, i) => { const v = chain.slice(0, i + 1).map((x) => x.visibility).filter((x) => x !== 'inherit').at(-1) ?? 'private'; return v === 'public'; });
      for (const p of [stranger, null]) {
        const lv = await level(nodes, p, path);
        if (path.split('/')[0] === 'stranger') continue; // stranger's own space
        if (closed) assert.equal(lv, 'none', `seed ${seed} ${path}`);
        assert.equal(lv, open ? 'read' : 'none', `seed ${seed} ${path}`);
      }
      assert.ok(chain.length <= 8);
      checked++;
    }
  }
  // the run must actually exercise every operation, or the property proves nothing
  for (let k = 0; k < 7; k++) assert.ok(succeeded[k] > 0, `op ${k} succeeded ${succeeded[k] || 0} times ${JSON.stringify(succeeded)}`);
  assert.ok(checked > 100, `checked ${checked}`);
});
