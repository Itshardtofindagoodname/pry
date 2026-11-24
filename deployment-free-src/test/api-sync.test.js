import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer, snapshot, push, writeObjs, packHashes, ADMIN_TOKEN, NOT_FOUND_BODY, ZERO } from './helpers.js';
import { ROUTES } from '../core/router.js';

// owner owns team (private folder) with repos; reader/writer/admin are listed on team/app.
async function world(config) {
  const s = makeServer(config);
  const t = {};
  for (const n of ['owner', 'reader', 'writer', 'admin', 'stranger']) t[n] = await s.signup(n === 'admin' ? 'boss' : n);
  const ok = async (m, p, opts) => { const r = await s.j(m, p, opts); assert.ok(r.status < 300, `${m} ${p}: ${r.status} ${r.text}`); return r.data; };
  await ok('POST', '/api/folders', { token: t.owner, body: { name: 'team', visibility: 'private' } });
  await ok('POST', '/api/repos', { token: t.owner, body: { parent: 'team', name: 'app' } });
  await ok('POST', '/api/repos', { token: t.owner, body: { name: 'pub', visibility: 'public' } });
  for (const r of ['reader', 'writer', 'admin']) await ok('PUT', '/api/node/team/app/people', { token: t.owner, body: { user: r === 'admin' ? 'boss' : r, role: { reader: 'read', writer: 'write', admin: 'admin' }[r] } });
  return { s, t, ok };
}

test('signup -> me, and ping marker', async () => {
  const s = makeServer();
  const tok = await s.signup('Alice');
  const me = await s.j('GET', '/api/me', { token: tok });
  assert.equal(me.status, 200);
  assert.deepEqual(me.data.user, { name: 'Alice', role: 'member' });
  const anon = await s.j('GET', '/api/me');
  assert.equal(anon.data.user, null);
  const ping = await s.j('GET', '/api/ping');
  assert.deepEqual(ping.data, { pry: 1, mode: 'org', name: 'test', rev: '2026-11-06.steady', free: 1, maxBody: 4194304, signup: true, features: ['browse', 'folders', 'settings', 'lanes', 'compare', 'pulls', 'issues', 'forks', 'edit', 'archive', 'blame', 'work'] });
  assert.equal(ping.headers.get('content-type'), 'application/json');
  assert.equal(ping.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(ping.headers.get('referrer-policy'), 'same-origin');
  assert.equal(ping.headers.get('cache-control'), 'no-store');
  // personal space was created at signup
  const roots = await s.j('GET', '/api/roots', { token: tok });
  assert.deepEqual(roots.data.items, [], 'personal spaces are not folders: the Folders page lists folders only');
});

test('create folder -> repo -> node/tree views', async () => {
  const { s, t } = await world();
  const tree = await s.j('GET', '/api/tree/team', { token: t.owner });
  assert.deepEqual(tree.data.items.map((x) => x.name), ['app']);
  const node = await s.j('GET', '/api/node/team/app', { token: t.reader });
  assert.equal(node.status, 200);
  assert.equal(node.data.node.name, 'app');
  assert.equal(node.data.node.people, undefined); // not admin
  assert.equal((await s.j('GET', '/api/node/team', { token: t.reader })).text, NOT_FOUND_BODY); // listed on the repo only
  const asOwner = await s.j('GET', '/api/node/team', { token: t.owner });
  assert.deepEqual(asOwner.data.children.map((x) => x.name), ['app']);
  assert.equal((await s.j('GET', '/api/node/team', { token: t.stranger })).text, NOT_FOUND_BODY);
  const shared = await s.j('GET', '/api/shared', { token: t.writer });
  assert.deepEqual(shared.data.items.map((x) => x.path), ['owner/app']); // projects are addressed by their flat name
});

test('Go-compat POST /api/repos splits a nested name; 409 on repeat', async () => {
  const { s, t } = await world();
  const r = await s.j('POST', '/api/repos', { token: t.owner, body: { name: 'team/web', visibility: 'org' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.path, 'owner/web', 'the address is owner/name wherever the project lives');
  assert.equal((await s.j('POST', '/api/repos', { token: t.owner, body: { name: 'team/web' } })).status, 409);
  // someone without write on the parent gets the same 404 as a missing folder
  assert.equal((await s.j('POST', '/api/repos', { token: t.stranger, body: { name: 'team/x' } })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('POST', '/api/repos', { token: t.reader, body: { name: 'team/x' } })).text, NOT_FOUND_BODY);
  await s.j('PUT', '/api/node/team/people', { token: t.owner, body: { user: 'reader', role: 'read' } });
  assert.deepEqual((await s.j('POST', '/api/repos', { token: t.reader, body: { name: 'team/x' } })).data, { error: 'you need write access' });
});

const SYNC = [
  ['GET', 'refs', 'read'], ['POST', 'missing', 'write'], ['POST', 'put', 'write'], ['POST', 'get', 'read'],
  ['POST', 'ref', 'write'], ['GET', 'meta', 'read'], ['PUT', 'meta', 'admin'],
];
const LV = { none: 0, read: 1, write: 2, admin: 3 };

test('each sync verb x persona gets the right status', async () => {
  const { s, t } = await world();
  const level = { null: 'none', stranger: 'none', reader: 'read', writer: 'write', admin: 'admin', owner: 'admin' };
  for (const [m, verb, min] of SYNC) {
    for (const who of Object.keys(level)) {
      const r = await s.j(m, `/api/r/team/app/-/${verb}`, { token: t[who], body: m === 'GET' ? undefined : (verb === 'ref' || verb === 'meta' ? {} : new Uint8Array(0)) });
      const L = level[who];
      if (L === 'none') assert.equal(r.text, NOT_FOUND_BODY, `${who} ${verb}`);
      else if (LV[L] < LV[min]) assert.deepEqual([r.status, r.data], [403, { error: `you need ${min} access` }], `${who} ${verb}`);
      else assert.ok(r.status !== 401 && r.status !== 403 && r.text !== NOT_FOUND_BODY, `${who} ${verb}: ${r.status} ${r.text}`);
    }
  }
});

test('writer may put, reader may not; push/pull round trip', async () => {
  const { s, t } = await world();
  const snap = snapshot({ 'a.txt': 'hello' });
  const body = new Uint8Array(writeObjs(snap.objs));
  assert.equal((await s.j('POST', '/api/r/team/app/-/put', { token: t.reader, body })).status, 403);
  assert.equal((await s.j('POST', '/api/r/team/app/-/put', { token: t.stranger, body })).text, NOT_FOUND_BODY);
  await push(s, t.writer, 'team/app', snap);
  const refs = await s.j('GET', '/api/r/team/app/-/refs', { token: t.reader });
  assert.deepEqual(refs.data, { lanes: { main: snap.commit }, marks: {}, default: 'main' });
  const miss = await s.call('POST', '/api/r/team/app/-/missing', { token: t.writer, body: new Uint8Array(packHashes([snap.commit, 'f'.repeat(64)])) });
  assert.equal(miss.headers.get('content-type'), 'application/octet-stream');
  assert.equal(Buffer.from(await miss.arrayBuffer()).toString('hex'), 'f'.repeat(64));
  const got = await s.call('POST', '/api/r/team/app/-/get', { token: t.reader, body: new Uint8Array(packHashes([snap.commit])) });
  assert.equal(got.status, 200);
  // second push of the same lane must be a fast-forward with the right old
  const snap2 = snapshot({ 'a.txt': 'hello2' }, { parents: [snap.commit], time: 2 });
  await push(s, t.writer, 'team/app', snap2, { old: snap.commit });
  const stale = await s.j('POST', '/api/r/team/app/-/ref', { token: t.writer, body: { kind: 'lanes', name: 'main', old: snap.commit, new: snap2.commit } });
  assert.equal(stale.status, 409); // old no longer matches
  const race = await s.j('POST', '/api/r/team/app/-/ref', { token: t.writer, body: { kind: 'lanes', name: 'main', old: ZERO, new: snap.commit } });
  assert.equal(race.status, 409);
  const force = await s.j('POST', '/api/r/team/app/-/ref', { token: t.writer, body: { kind: 'lanes', name: 'main', old: snap2.commit, new: snap.commit, force: true } });
  assert.equal(force.status, 403);
});

test('put charges the repo owner and respects the account cap', async () => {
  const { s, t } = await world({ accountCapBytes: 10 });
  const snap = snapshot({ 'a.txt': 'x'.repeat(50) });
  const r = await s.j('POST', '/api/r/team/app/-/put', { token: t.writer, body: new Uint8Array(writeObjs(snap.objs)) });
  assert.equal(r.status, 413);
  assert.equal((await s.kv.list('ix:')).length, 0); // nothing indexed
});

test('address parsing: encoded slashes/dots, double encoding, backslash, overlong, reserved', async () => {
  const { s, t } = await world();
  const bad = [
    '/api/r/team%2Fapp/-/refs', '/api/r/team%2fapp/refs', '/api/r/%2e%2e/-/refs', '/api/r/team/app/%2e%2e%2f%2e%2e/-/refs', '/api/r/team/x%2e%2e/-/refs',
    '/api/r/team%252Fapp/-/refs', '/api/r/%252e%252e/-/refs', '/api/r/team%5Capp/-/refs', '/api/r/team/app%00/-/refs',
    '/api/r/' + 'a/'.repeat(9) + '-/refs', '/api/r/' + 'x'.repeat(3000) + '/-/refs', '/api/r/api/-/refs', '/api/r/team/app/-/-/refs',
    '/api/r/team/%ZZ/-/refs', '/api/r/team//app/-/refs', '/api/r/team/app./-/refs',
  ];
  for (const p of bad) {
    const r = await s.j('GET', p, { token: t.owner });
    assert.equal(r.status, 404, p);
    assert.equal(r.text, NOT_FOUND_BODY, p);
  }
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: t.owner })).status, 200);
  assert.equal((await s.j('GET', '/api/r/TEAM/App/-/refs', { token: t.owner })).status, 200); // case-insensitive
  // The URL parser itself folds a whole "%2e%2e" segment into "..", so this IS the path team/app: still fully gated.
  assert.equal((await s.j('GET', '/api/r/pub/%2e%2e/team/app/-/refs', { token: t.stranger })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('GET', '/api/r/pub/%2e%2e/team/app/-/refs', { token: t.reader })).status, 200);
});

test('identical 404 for missing vs invisible repo on every repo route', async () => {
  const { s, t } = await world();
  const repoRoutes = ROUTES.filter((r) => r.pattern.startsWith('/api/r/*repo/'));
  for (const r of repoRoutes) {
    const fill = (p) => r.pattern.replace('*repo', p).replace(':id', 'main');
    const body = r.method === 'GET' ? undefined : {};
    const a = await s.call(r.method, fill('team/app'), { token: t.stranger, body });
    const b = await s.call(r.method, fill('team/nope'), { token: t.stranger, body });
    const c = await s.call(r.method, fill('nobody/app'), { token: t.stranger, body });
    const anon = await s.call(r.method, fill('team/app'), { body });
    const texts = await Promise.all([a, b, c, anon].map((x) => x.text()));
    for (const [i, x] of [a, b, c, anon].entries()) {
      assert.equal(x.status, 404, r.pattern);
      assert.equal(texts[i], NOT_FOUND_BODY, r.pattern);
      const hs = [...x.headers].filter(([k]) => k !== 'date');
      assert.deepEqual(hs, [...a.headers].filter(([k]) => k !== 'date'), r.pattern);
    }
  }
  // a folder is not a repo: same 404
  assert.equal((await s.j('GET', '/api/r/team/-/refs', { token: t.owner })).text, NOT_FOUND_BODY);
  // trashed repo: same 404
  await s.j('DELETE', '/api/node/team/app', { token: t.owner });
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: t.owner })).text, NOT_FOUND_BODY);
});

test('signed out: public repo needing more is 401, private is 404', async () => {
  const { s } = await world();
  assert.deepEqual((await s.j('POST', '/api/r/owner/pub/put', { body: new Uint8Array(0) })).status, 401);
  assert.equal((await s.j('POST', '/api/r/team/app/-/put', { body: new Uint8Array(0) })).text, NOT_FOUND_BODY);
});

test('put over maxBody is 413 and the stream is not read past the cap', async () => {
  const { s, t } = await world({ maxBody: 4096 });
  let pulled = 0;
  const stream = new ReadableStream({ pull(ctl) { pulled += 1024; ctl.enqueue(new Uint8Array(1024)); if (pulled > 1 << 20) ctl.close(); } });
  const req = new Request('https://pry.test/api/r/team/app/-/put', { method: 'POST', body: stream, duplex: 'half', headers: { 'x-pry': '1', authorization: 'Bearer ' + t.writer } });
  const res = await s.handler(req, { ip: '1.2.3.4' });
  assert.equal(res.status, 413);
  assert.ok(pulled <= 4096 + 2048, `pulled ${pulled}`);
});

test('Content-Length above the cap is refused without reading', async () => {
  const { s, t } = await world({ maxBody: 4096 });
  let pulled = 0;
  const stream = new ReadableStream({ pull(ctl) { pulled++; ctl.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
  const req = new Request('https://pry.test/api/r/team/app/-/put', { method: 'POST', body: stream, duplex: 'half', headers: { 'x-pry': '1', 'content-length': '999999', authorization: 'Bearer ' + t.writer } });
  const res = await s.handler(req, { ip: '1.2.3.4' });
  assert.equal(res.status, 413);
  assert.equal(pulled, 0);
  // JSON routes are capped at 64 KiB
  const big = await s.j('POST', '/api/signup', { body: { name: 'x'.repeat(70000) } });
  assert.equal(big.status, 413);
});

test('missing X-Pry => 403 on state-changing /api/ requests', async () => {
  const s = makeServer();
  const r = await s.handler(new Request('https://pry.test/api/signup', { method: 'POST', body: '{"name":"bob"}' }), { ip: '1.1.1.1' });
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: 'missing X-Pry header' });
});

test('cookie and Bearer both work; cookie flags; logout clears; no token from query', async () => {
  const s = makeServer();
  const tok = await s.signup('carol');
  const login = await s.call('POST', '/api/login', { body: { token: tok } });
  assert.equal(login.status, 200);
  const sc = login.headers.get('set-cookie');
  assert.match(sc, /^pry_token=[^;]+; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Strict; Secure$/);
  const https = makeServer();
  const tok2 = await https.signup('dave');
  const l2 = await https.handler(new Request('https://pry.test/api/login', { method: 'POST', headers: { 'x-pry': '1' }, body: JSON.stringify({ token: tok2 }) }), { ip: '1.1.1.1' });
  assert.match(l2.headers.get('set-cookie'), /; Secure$/);
  const cookie = sc.split(';')[0];
  assert.equal((await s.j('GET', '/api/me', { headers: { cookie } })).data.user.name, 'carol');
  assert.equal((await s.j('GET', '/api/me', { token: tok })).data.user.name, 'carol');
  assert.equal((await s.j('GET', '/api/me?token=' + tok)).data.user, null);
  assert.equal((await s.j('GET', '/api/me?pry_token=' + tok)).data.user, null);
  const out = await s.call('POST', '/api/logout', { headers: { cookie } });
  assert.match(out.headers.get('set-cookie'), /^pry_token=; Path=\/; Max-Age=0; HttpOnly; SameSite=Strict; Secure$/);
  assert.equal((await s.j('POST', '/api/login', { body: { token: tok + 'x' } })).status, 401);
});

test('Origin check for cookie-authenticated state changes; Bearer exempt', async () => {
  const s = makeServer();
  const tok = await s.signup('erin');
  const cookie = 'pry_token=' + tok;
  const evil = await s.j('POST', '/api/folders', { headers: { cookie, origin: 'https://evil.example' }, body: { name: 'f1' } });
  assert.equal(evil.status, 403);
  const nul = await s.j('POST', '/api/folders', { headers: { cookie, origin: 'null' }, body: { name: 'f1' } });
  assert.equal(nul.status, 403);
  const same = await s.j('POST', '/api/folders', { headers: { cookie, origin: 'https://pry.test' }, body: { name: 'f1' } });
  assert.equal(same.status, 201);
  const noOrigin = await s.j('POST', '/api/folders', { headers: { cookie }, body: { name: 'f2' } });
  assert.equal(noOrigin.status, 201);
  const bearer = await s.j('POST', '/api/folders', { token: tok, headers: { origin: 'https://evil.example' }, body: { name: 'f3' } });
  assert.equal(bearer.status, 201);
});

test('uncaught exception => generic 500 with no leak', async () => {
  const { s, t } = await world();
  const get = s.kv.get;
  s.kv.get = async (k) => { if (k.startsWith('refs:')) throw new Error('SECRET internal detail /etc/passwd'); return get(k); };
  const r = await s.j('GET', '/api/r/team/app/-/refs', { token: t.owner });
  assert.equal(r.status, 500);
  assert.deepEqual(JSON.parse(r.text), { error: 'server error', code: 'Error' }); // the kind of error, never its message
  assert.ok(!r.text.includes('SECRET') && !r.text.includes('passwd'));
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('meta: writer cannot PUT; admin PUT cannot change visibility/collaborators/name; GET hides collaborators', async () => {
  const { s, t } = await world();
  const url = '/api/r/team/app/-/meta';
  const w = await s.j('PUT', url, { token: t.writer, body: { description: 'x' } });
  assert.deepEqual([w.status, w.data], [403, { error: 'you need admin access' }]);
  const evil = { name: 'renamed', description: 'hi', created: 1, forkOf: 'x', archived: false, editor: { tabSize: 99 } };
  const a = await s.j('PUT', url, { token: t.admin, body: evil });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.data.name, 'app');
  assert.equal(a.data.visibility, 'inherit', 'it still takes its openness from its folder');
  assert.equal(a.data.description, 'hi');
  assert.equal(a.data.editor.tabSize, 2);
  assert.equal(a.data.forkOf, undefined);
  assert.deepEqual(a.data.collaborators, { reader: 'read', writer: 'write', boss: 'admin' });
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: t.stranger })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs')).text, NOT_FOUND_BODY);
  const asReader = await s.j('GET', url, { token: t.reader });
  assert.equal(asReader.data.collaborators, null);
  assert.equal(asReader.data.description, 'hi');
  const asAdmin = await s.j('GET', url, { token: t.admin });
  assert.equal(asAdmin.data.collaborators.reader, 'read');
  // the settings page saves visibility and team with the rest: an admin may, through the same node rules
  const team = { reader: 'read', writer: 'write', boss: 'admin', stranger: 'read' };
  const grown = await s.j('PUT', url, { token: t.admin, body: { description: 'hi', visibility: 'private', collaborators: team } });
  assert.equal(grown.status, 200, grown.text);
  assert.equal(grown.data.visibility, 'private');
  assert.equal(grown.data.collaborators.stranger, 'read');
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: t.stranger })).status, 200, 'the new team member can open it');
  delete team.stranger;
  assert.equal((await s.j('PUT', url, { token: t.admin, body: { description: 'hi', collaborators: team } })).status, 200);
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: t.stranger })).text, NOT_FOUND_BODY, 'and is shut out again when removed');
  assert.equal((await s.j('PUT', url, { token: t.admin, body: { visibility: 'public' } })).status, 409, 'public inside a private folder is refused');
  assert.equal((await s.j('PUT', url, { token: t.admin, body: { collaborators: { x: 'owner' } } })).status, 400);
  // validation (Go Meta.Validate rules)
  for (const body of [{ icon: '../x.png' }, { icon: 'logo.exe' }, { website: 'javascript:alert(1)' }, { links: [{ label: 'x', url: 'javascript:1' }] }, { description: 'x'.repeat(501) }, { topics: 'nope' }]) {
    assert.equal((await s.j('PUT', url, { token: t.admin, body })).status, 400, JSON.stringify(body));
  }
});

test('archived repo rejects put and ref', async () => {
  const { s, t } = await world();
  await s.j('PUT', '/api/r/team/app/-/meta', { token: t.admin, body: { archived: true } });
  const snap = snapshot({ 'a.txt': 'hi' });
  assert.equal((await s.j('POST', '/api/r/team/app/-/put', { token: t.writer, body: new Uint8Array(writeObjs(snap.objs)) })).status, 403);
  assert.equal((await s.j('POST', '/api/r/team/app/-/ref', { token: t.writer, body: { kind: 'lanes', name: 'main', old: ZERO, new: snap.commit } })).status, 403);
});

test('deployer: admin routes only; no repo access', async () => {
  const { s, t } = await world();
  assert.equal((await s.j('PUT', '/api/admin/signup', { token: t.owner, body: { open: false } })).status, 403);
  assert.equal((await s.j('PUT', '/api/admin/signup', { body: { open: false } })).status, 401);
  assert.deepEqual((await s.j('PUT', '/api/admin/signup', { token: ADMIN_TOKEN, body: { open: false } })).data, { open: false });
  assert.equal((await s.j('GET', '/api/ping')).data.signup, false);
  assert.equal((await s.j('POST', '/api/signup', { body: { name: 'late' }, ip: '9.9.9.9' })).status, 403);
  // deployer can see nothing private, and cannot write even public things
  assert.equal((await s.j('GET', '/api/r/team/app/-/refs', { token: ADMIN_TOKEN })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('GET', '/api/node/team', { token: ADMIN_TOKEN })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('GET', '/api/r/owner/pub/refs', { token: ADMIN_TOKEN })).status, 200); // public, like anyone
  assert.equal((await s.j('POST', '/api/r/owner/pub/put', { token: ADMIN_TOKEN, body: new Uint8Array(0) })).status, 403);
  assert.equal((await s.j('POST', '/api/repos', { token: ADMIN_TOKEN, body: { name: 'mine' } })).status, 403);
  // disable a user: their token stops working
  assert.equal((await s.j('PUT', '/api/admin/users/stranger/disabled', { token: ADMIN_TOKEN, body: { disabled: true } })).status, 200);
  assert.equal((await s.j('GET', '/api/me', { token: t.stranger })).data.user, null);
});

test('token rotation: self or deployer only', async () => {
  const { s, t } = await world();
  assert.equal((await s.j('POST', '/api/users/owner/token', { token: t.reader })).status, 403);
  const r = await s.j('POST', '/api/users/reader/token', { token: t.reader });
  assert.equal(r.status, 200);
  assert.equal((await s.j('GET', '/api/me', { token: t.reader })).data.user, null);
  assert.equal((await s.j('GET', '/api/me', { token: r.data.token })).data.user.name, 'reader');
  assert.equal((await s.j('POST', '/api/users/writer/token', { token: ADMIN_TOKEN })).status, 200);
});

test('node mutations: people, visibility, move, delete, trash, restore', async () => {
  const { s, t } = await world();
  assert.equal((await s.j('PUT', '/api/node/team/app/visibility', { token: t.writer, body: { visibility: 'private' } })).status, 403);
  assert.equal((await s.j('PUT', '/api/node/team/app/visibility', { token: t.admin, body: { visibility: 'private' } })).status, 200);
  await s.j('POST', '/api/folders', { token: t.owner, body: { name: 'other' } });
  assert.equal((await s.j('POST', '/api/node/team/app/move', { token: t.owner, body: { to: 'other' } })).status, 200);
  assert.equal((await s.j('GET', '/api/r/other/app/-/refs', { token: t.reader })).status, 200);
  const del = await s.j('DELETE', '/api/node/other/app', { token: t.owner });
  assert.equal(del.status, 200);
  const trash = await s.j('GET', '/api/trash', { token: t.owner });
  assert.equal(trash.data.length, 1);
  assert.equal(trash.data[0].name, 'app');
  assert.equal((await s.j('POST', `/api/trash/${del.data.trashId}/restore`, { token: t.stranger })).text, NOT_FOUND_BODY);
  assert.equal((await s.j('POST', `/api/trash/${del.data.trashId}/restore`, { token: t.owner })).status, 200);
  assert.equal((await s.j('GET', '/api/trash')).status, 401);
});

test('unknown /api/ route => 404; non-api path => 404; HEAD/unknown method => 404', async () => {
  const s = makeServer();
  assert.equal((await s.j('GET', '/api/nope')).text, NOT_FOUND_BODY);
  assert.equal((await s.j('GET', '/nowhere')).status, 404);
  assert.equal((await s.j('GET', '/')).status, 200, 'the home page carries its own link-preview tags');
  assert.equal((await s.j('PATCH', '/api/ping')).status, 404);
});

test('route table completeness: every ROUTES entry is reachable, nothing else is', async () => {
  const s = makeServer();
  const tok = await s.signup('owner');
  assert.equal((await s.j('POST', '/api/repos', { token: tok, body: { name: 'pub', visibility: 'public' } })).status, 201);
  // Signed out, against a public repo: an unreachable route would be the unknown-route 404; every real one answers otherwise.
  const fill = (p) => p.replace('*repo', 'owner/pub').replace('*path', 'owner').replace(':owner', 'owner').replace(':name', 'pub').replace(':id', 'main').replace(':user', 'owner');
  for (const r of ROUTES) {
    assert.ok(['none', 'user', 'deployer', 'level'].includes(r.auth), r.pattern);
    if (r.auth === 'level') assert.ok(['read', 'write', 'admin'].includes(r.min), r.pattern);
    else assert.equal(r.min, undefined, r.pattern);
    const res = await s.j(r.method, fill(r.pattern), { body: r.method === 'GET' ? undefined : {} });
    assert.notEqual(res.text, NOT_FOUND_BODY, `${r.method} ${r.pattern} unreachable`);
    if (r.auth === 'user' || r.auth === 'deployer' || (r.auth === 'level' && r.min !== 'read')) assert.equal(res.status, 401, `${r.method} ${r.pattern}`);
  }
  // Paths that look like routes but are not in ROUTES are 404
  for (const [m, p] of [['GET', '/api/r/a/-/nothing'], ['GET', '/api/r/a/-/fork'], ['GET', '/api/users'], ['POST', '/api/quit']]) {
    assert.equal((await s.j(m, p, { body: m === 'GET' ? undefined : {} })).text, NOT_FOUND_BODY, `${m} ${p}`);
  }
  assert.equal(new Set(ROUTES.map((r) => r.method + ' ' + r.pattern)).size, ROUTES.length);
});
