// Lanes, editing, compare, search, blame, zip, pull requests, issues and forks on the free server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { makeServer } from './helpers.js';

async function world() {
  const s = makeServer();
  const owner = await s.signup('owner');
  const dev = await s.signup('dev');
  const stranger = await s.signup('stranger');
  assert.equal((await s.j('POST', '/api/repos', { token: owner, body: { name: 'app', visibility: 'public' } })).status, 201);
  const base = '/api/r/owner/app';
  const commit = (token, lane, message, changes, extra = {}) => s.j('POST', base + '/commit', { token, body: { lane, message, changes, ...extra } });
  const first = await commit(owner, 'main', 'first', [
    { path: 'README.md', content: '# app\n' },
    { path: 'src/a.txt', content: 'one\ntwo\nthree\nfour\nfive\n' },
    { path: 'logo.bin', content: Buffer.from([0, 1, 2, 3, 255]).toString('base64'), encoding: 'base64' },
  ]);
  assert.equal(first.status, 200, first.text);
  return { s, owner, dev, stranger, base, commit, c1: first.data.id };
}
const refs = async (w) => (await w.s.j('GET', w.base + '/refs', { token: w.owner })).data;

test('web commit builds history; tree, file, log, moment read it back', async () => {
  const w = await world();
  const r = await w.commit(w.owner, 'main', 'second', [{ path: 'src/a.txt', content: 'one\nTWO\nthree\nfour\nfive\n' }, { path: 'new/deep/file.md', content: 'x' }], { });
  assert.equal(r.status, 200, r.text);
  const tree = await w.s.j('GET', w.base + '/tree?path=src', { token: w.owner });
  assert.deepEqual(tree.data.items.map((i) => i.name), ['a.txt']);
  const file = await w.s.call('GET', w.base + '/file?path=src/a.txt', { token: w.owner });
  assert.equal(await file.text(), 'one\nTWO\nthree\nfour\nfive\n');
  const log = await w.s.j('GET', w.base + '/log', { token: w.owner });
  assert.deepEqual(log.data.items.map((m) => m.msg), ['second', 'first']);
  const mom = await w.s.j('GET', `${w.base}/moment/${r.data.id}`, { token: w.owner });
  assert.deepEqual(mom.data.files.map((f) => [f.path, f.kind]), [['new/deep/file.md', 'added'], ['src/a.txt', 'modified']]);
  // rename and delete
  const r2 = await w.commit(w.owner, 'main', 'tidy', [{ op: 'rename', from: 'new', path: 'moved' }, { op: 'delete', path: 'README.md' }]);
  assert.equal(r2.status, 200, r2.text);
  const t = await w.s.j('GET', w.base + '/tree', { token: w.owner });
  assert.deepEqual(t.data.items.map((i) => i.name).sort(), ['logo.bin', 'moved', 'src']);
  assert.equal((await w.commit(w.stranger ?? w.dev, 'main', 'nope', [{ path: 'x', content: 'x' }])).status, 403);
});

test('a stale browser edit is refused with the folded-in text', async () => {
  const w = await world();
  const second = await w.commit(w.owner, 'main', 'second', [{ path: 'src/a.txt', content: 'ONE\ntwo\nthree\nfour\nfive\n' }]);
  const stale = await w.commit(w.owner, 'main', 'mine', [{ path: 'src/a.txt', content: 'one\ntwo\nthree\nfour\nFIVE\n', base: w.c1 }]);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.stale[0].path, 'src/a.txt');
  assert.equal(stale.data.stale[0].merged, 'ONE\ntwo\nthree\nfour\nFIVE\n');
  assert.equal(stale.data.stale[0].conflicts, 0);
  assert.equal(stale.data.tip, second.data.id);
  assert.equal((await refs(w)).lanes.main, second.data.id); // nothing was saved
});

test('lanes, marks and refs/edit', async () => {
  const w = await world();
  const e = (token, body) => w.s.j('POST', w.base + '/refs/edit', { token, body });
  assert.equal((await e(w.owner, { op: 'lane.create', name: 'feature', from: 'main' })).status, 200);
  assert.equal((await e(w.owner, { op: 'lane.create', name: 'feature', from: 'main' })).status, 409);
  assert.equal((await e(w.owner, { op: 'mark.create', name: 'v1', from: 'main' })).status, 200);
  assert.equal((await e(w.dev, { op: 'lane.create', name: 'x' })).status, 403);
  await w.commit(w.owner, 'feature', 'work', [{ path: 'f.txt', content: 'f' }]);
  const l = await w.s.j('GET', w.base + '/lanes', { token: w.owner });
  assert.equal(l.data.default, 'main');
  const f = l.data.lanes.find((x) => x.name === 'feature');
  assert.deepEqual([f.ahead, f.behind, f.merged, f.default], [1, 0, false, false]);
  assert.equal(l.data.lanes.find((x) => x.name === 'main').default, true);
  const c = await w.s.j('GET', `${w.base}/compare?a=main&b=feature`, { token: w.owner });
  assert.deepEqual(c.data.files.map((x) => [x.path, x.kind]), [['f.txt', 'added']]);
  assert.equal(c.data.moments.length, 1);
  const has = await w.s.j('GET', `${w.base}/contains?id=${w.c1}`, { token: w.owner });
  assert.deepEqual([has.data.lanes, has.data.marks], [['feature', 'main'], ['v1']]);
  // bulk: merge + delete
  const bulk = await w.s.j('POST', w.base + '/lanes', { token: w.owner, body: { op: 'merge', lanes: ['feature', 'ghost'], deleteAfter: true } });
  assert.equal(bulk.status, 200, bulk.text);
  assert.deepEqual(bulk.data.results.map((x) => [x.lane, x.status, !!x.deleted]), [['feature', 'merged', true], ['ghost', 'missing', false]]);
  const after = await refs(w);
  assert.deepEqual(Object.keys(after.lanes), ['main']);
  const tree = await w.s.j('GET', w.base + '/tree', { token: w.owner });
  assert.ok(tree.data.items.some((i) => i.name === 'f.txt'));
  assert.equal((await e(w.owner, { op: 'lane.delete', name: 'main' })).status, 400);
  assert.equal((await e(w.owner, { op: 'mark.delete', name: 'v1' })).status, 200);
  assert.equal((await e(w.owner, { op: 'lane.default', name: 'main' })).status, 200);
});

test('search, blame and text diff', async () => {
  const w = await world();
  await w.commit(w.owner, 'main', 'edit', [{ path: 'src/a.txt', content: 'one\ntwo\nTHREE\nfour\nfive\n' }]);
  const se = await w.s.j('GET', w.base + '/search?q=three', { token: w.owner });
  assert.deepEqual(se.data.lines, [{ path: 'src/a.txt', line: 3, text: 'THREE' }]);
  assert.deepEqual((await w.s.j('GET', w.base + '/search?q=logo', { token: w.owner })).data.files, [{ path: 'logo.bin' }]);
  assert.equal((await w.s.j('GET', w.base + '/search?q=a', { token: w.owner })).status, 400);
  const bl = await w.s.j('GET', w.base + '/blame?path=src/a.txt', { token: w.owner });
  assert.equal(bl.status, 200, bl.text);
  assert.equal(bl.data.commits.length, 2);
  assert.deepEqual(bl.data.lines.map((i) => bl.data.commits[i].msg), ['first', 'first', 'edit', 'first', 'first']);
  assert.equal((await w.s.j('GET', w.base + '/blame?path=logo.bin', { token: w.owner })).status, 400);
  const d = await w.s.j('POST', w.base + '/diff', { token: w.owner, body: { files: [{ path: 'x', old: 'a\nb\n', new: 'a\nc\n' }] } });
  assert.deepEqual([d.data.files[0].add, d.data.files[0].del], [1, 1]);
});

test('the .zip holds every file, intact', async () => {
  const w = await world();
  const res = await w.s.call('GET', w.base + '/archive', { token: w.owner });
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const buf = Buffer.from(await res.arrayBuffer());
  const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  const n = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const got = {};
  for (let i = 0; i < n; i++) {
    const [csize, , nl, el, cl, off] = [buf.readUInt32LE(p + 20), buf.readUInt32LE(p + 24), buf.readUInt16LE(p + 28), buf.readUInt16LE(p + 30), buf.readUInt16LE(p + 32), buf.readUInt32LE(p + 42)];
    const name = buf.subarray(p + 46, p + 46 + nl).toString();
    const method = buf.readUInt16LE(p + 10);
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(start, start + csize);
    got[name] = method === 8 ? inflateRawSync(raw) : raw;
    p += 46 + nl + el + cl;
  }
  assert.deepEqual(Object.keys(got).sort(), ['README.md', 'logo.bin', 'src/a.txt']);
  assert.equal(got['src/a.txt'].toString(), 'one\ntwo\nthree\nfour\nfive\n');
  assert.deepEqual([...got['logo.bin']], [0, 1, 2, 3, 255]);
});

test('pull request: open, discuss, review, merge', async () => {
  const w = await world();
  await w.s.j('PUT', '/api/node/owner/app/people', { token: w.owner, body: { user: 'dev', role: 'write' } });
  await w.s.j('POST', w.base + '/refs/edit', { token: w.owner, body: { op: 'lane.create', name: 'topic', from: 'main' } });
  const nothing = await w.s.j('POST', w.base + '/threads', { token: w.dev, body: { kind: 'pr', title: 'empty', headLane: 'topic' } });
  assert.equal(nothing.status, 400); // nothing to propose yet
  await w.commit(w.dev, 'topic', 'add b', [{ path: 'b.txt', content: 'b\n' }]);
  const made = await w.s.j('POST', w.base + '/threads', { token: w.dev, body: { kind: 'pr', title: 'Add b', body: 'please', headLane: 'topic', labels: ['Feature'] } });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.data.n, 1);
  assert.equal((await w.s.j('POST', w.base + '/threads', { token: w.dev, body: { kind: 'pr', title: 'again', headLane: 'topic' } })).status, 409);
  const list = await w.s.j('GET', w.base + '/threads', { token: w.stranger });
  assert.deepEqual(list.data.counts, { pr: { open: 1, done: 0 }, issue: { open: 0, done: 0 } });
  assert.deepEqual([list.data.items[0].title, list.data.items[0].labels], ['Add b', ['feature']]);
  const one = await w.s.j('GET', w.base + '/threads/1', { token: w.stranger });
  assert.equal(one.data.status.ahead.length, 1);
  assert.deepEqual([one.data.status.mergeable, one.data.status.fast, one.data.canMerge, one.data.canEdit], [true, true, false, false]);
  const diff = await w.s.j('GET', w.base + '/threads/1/diff', { token: w.stranger });
  assert.deepEqual(diff.data.files.map((f) => f.path), ['b.txt']);
  assert.equal((await w.s.j('POST', w.base + '/threads/1/comment', { token: w.stranger, body: { body: 'nice' } })).status, 200);
  assert.equal((await w.s.j('POST', w.base + '/threads/1/review', { token: w.stranger, body: { verdict: 'approve' } })).status, 403);
  const rv = await w.s.j('POST', w.base + '/threads/1/review', { token: w.owner, body: { verdict: 'approve', body: 'ok', comments: [{ path: 'b.txt', line: 1, text: 'hm' }] } });
  assert.equal(rv.status, 200, rv.text);
  assert.equal((await w.s.j('GET', w.base + '/threads?kind=pr', { token: w.owner })).data.items[0].review, 'approved');
  assert.equal((await w.s.j('POST', w.base + '/threads/1/merge', { token: w.stranger, body: {} })).status, 403);
  const merged = await w.s.j('POST', w.base + '/threads/1/merge', { token: w.owner, body: { how: 'squash' } });
  assert.equal(merged.status, 200, merged.text);
  assert.equal(merged.data.state, 'merged');
  const tree = await w.s.j('GET', w.base + '/tree', { token: w.owner });
  assert.ok(tree.data.items.some((i) => i.name === 'b.txt'));
  const log = await w.s.j('GET', w.base + '/log', { token: w.owner });
  assert.equal(log.data.items[0].msg, 'Add b (#1)');
  assert.equal((await w.s.j('POST', w.base + '/threads/1/merge', { token: w.owner, body: {} })).status, 400); // already merged
  const done = await w.s.j('GET', w.base + '/threads?state=all', { token: w.owner });
  assert.equal(done.data.items[0].state, 'merged');
});

test('conflicting pull request: conflicts are listed and resolving merges them', async () => {
  const w = await world();
  await w.s.j('POST', w.base + '/refs/edit', { token: w.owner, body: { op: 'lane.create', name: 'topic', from: 'main' } });
  await w.commit(w.owner, 'topic', 'topic change', [{ path: 'src/a.txt', content: 'one\ntwo\nTOPIC\nfour\nfive\n' }]);
  await w.commit(w.owner, 'main', 'main change', [{ path: 'src/a.txt', content: 'one\ntwo\nMAIN\nfour\nfive\n' }]);
  const pr = await w.s.j('POST', w.base + '/threads', { token: w.owner, body: { kind: 'pr', title: 'clash', headLane: 'topic' } });
  assert.equal(pr.status, 201, pr.text);
  const st = await w.s.j('GET', w.base + '/threads/1', { token: w.owner });
  assert.deepEqual([st.data.status.mergeable, st.data.status.conflicts], [false, ['src/a.txt']]);
  const plain = await w.s.j('POST', w.base + '/threads/1/merge', { token: w.owner, body: {} });
  assert.equal(plain.status, 409);
  assert.match(plain.data.error, /src\/a\.txt/);
  const cf = await w.s.j('GET', w.base + '/threads/1/conflicts', { token: w.owner });
  assert.equal(cf.status, 200, cf.text);
  assert.equal(cf.data.files[0].kind, 'text');
  assert.match(cf.data.files[0].merged, /<<<<<<< main/);
  assert.equal((await w.s.j('POST', w.base + '/threads/1/resolve', { token: w.owner, body: { tip: cf.data.tip, head: cf.data.head, files: {} } })).status, 409);
  const bad = await w.s.j('POST', w.base + '/threads/1/resolve', { token: w.owner, body: { tip: cf.data.tip, head: cf.data.head, files: { 'src/a.txt': { content: cf.data.files[0].merged } } } });
  assert.equal(bad.status, 409); // markers left in
  const ok = await w.s.j('POST', w.base + '/threads/1/resolve', { token: w.owner, body: { tip: cf.data.tip, head: cf.data.head, files: { 'src/a.txt': { content: 'one\ntwo\nBOTH\nfour\nfive\n' } } } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.state, 'merged');
  const file = await w.s.call('GET', w.base + '/file?path=src/a.txt', { token: w.owner });
  assert.equal(await file.text(), 'one\ntwo\nBOTH\nfour\nfive\n');
  const log = await w.s.j('GET', w.base + '/log', { token: w.owner });
  assert.equal(log.data.items[0].parents.length, 2);
});

test('issues: open, label, close, reopen', async () => {
  const w = await world();
  const anon = await w.s.j('POST', w.base + '/threads', { body: { kind: 'issue', title: 'x' } });
  assert.equal(anon.status, 401);
  const made = await w.s.j('POST', w.base + '/threads', { token: w.stranger, body: { kind: 'issue', title: 'It breaks', body: 'steps', labels: ['bug'] } });
  assert.equal(made.status, 201);
  const t = (await w.s.j('GET', w.base + '/threads/1', { token: w.owner })).data;
  assert.deepEqual([t.thread.labels, t.canEdit, t.thread.author], [[], true, 'stranger']); // a reader cannot set labels
  assert.equal((await w.s.j('PATCH', w.base + '/threads/1', { token: w.dev, body: { state: 'closed' } })).status, 403);
  const lab = await w.s.j('PATCH', w.base + '/threads/1', { token: w.owner, body: { labels: ['Bug', 'bug', 'ui'], summary: 'looking' } });
  assert.deepEqual([lab.data.labels, lab.data.summary], [['bug', 'ui'], 'looking']);
  const closed = await w.s.j('PATCH', w.base + '/threads/1', { token: w.stranger, body: { state: 'closed' } });
  assert.equal(closed.data.state, 'closed');
  assert.equal(closed.data.events.at(-1).kind, 'state');
  assert.equal((await w.s.j('GET', w.base + '/threads', { token: w.owner })).data.items.length, 0);
  assert.equal((await w.s.j('GET', w.base + '/threads?state=all&kind=issue', { token: w.owner })).data.items.length, 1);
  assert.equal((await w.s.j('PATCH', w.base + '/threads/1', { token: w.stranger, body: { state: 'open' } })).data.state, 'open');
  assert.equal((await w.s.j('GET', w.base + '/threads/9', { token: w.owner })).status, 404);
  const work = await w.s.j('GET', '/api/work', { token: w.stranger });
  assert.deepEqual(work.data.mine.map((x) => [x.repo, x.n]), [['owner/app', 1]]);
});

test('fork, change it, open a pull request from the fork, keep it in step', async () => {
  const w = await world();
  const fk = await w.s.j('POST', w.base + '/fork', { token: w.dev, body: {} });
  assert.equal(fk.status, 201, fk.text);
  assert.equal(fk.data.name, 'dev/app-fork');
  const fbase = '/api/r/dev/app-fork';
  const info = await w.s.j('GET', fbase + '/info', { token: w.dev });
  assert.deepEqual([info.data.fork.of, info.data.fork.by, info.data.fork.ahead, info.data.fork.behind], ['owner/app', 'dev', 0, 0]);
  assert.equal((await w.s.j('GET', fbase + '/info', { token: w.owner })).status, 404); // forks start private
  const ls = await w.s.j('GET', w.base + '/forks', { token: w.dev });
  assert.deepEqual(ls.data.forks.map((f) => [f.name, f.status]), [['dev/app-fork', 'unchanged']]);
  assert.equal((await w.s.j('GET', w.base + '/forks', { token: w.stranger })).data.forks.length, 0);
  const tree = await w.s.j('GET', fbase + '/tree', { token: w.dev });
  assert.deepEqual(tree.data.items.map((i) => i.name), ['src', 'logo.bin', 'README.md']);
  // the fork keeps its own settings across a settings save
  const meta = (await w.s.j('GET', fbase + '/meta', { token: w.dev })).data;
  assert.equal((await w.s.j('PUT', fbase + '/meta', { token: w.dev, body: meta })).status, 200);
  assert.equal((await w.s.j('GET', fbase + '/info', { token: w.dev })).data.fork.of, 'owner/app');
  // work in the fork, propose it
  const mine = await w.s.j('POST', fbase + '/commit', { token: w.dev, body: { lane: 'main', message: 'fork work', changes: [{ path: 'fork.txt', content: 'hi' }] } });
  assert.equal(mine.status, 200, mine.text);
  assert.equal((await w.s.j('GET', fbase + '/info', { token: w.dev })).data.fork.ahead, 1);
  const pr = await w.s.j('POST', w.base + '/threads', { token: w.dev, body: { kind: 'pr', title: 'From my fork', headRepo: 'dev/app-fork', headLane: 'main' } });
  assert.equal(pr.status, 201, pr.text);
  assert.equal((await w.s.j('POST', w.base + '/threads', { token: w.stranger, body: { kind: 'pr', title: 'x', headRepo: 'dev/app-fork', headLane: 'main' } })).status, 404); // cannot see it
  // the fork moves on: the pull request notices
  await w.s.j('POST', fbase + '/commit', { token: w.dev, body: { lane: 'main', message: 'more', changes: [{ path: 'more.txt', content: 'm' }] } });
  const one = await w.s.j('GET', w.base + '/threads/1', { token: w.owner });
  assert.equal(one.data.status.ahead.length, 2);
  assert.equal(one.data.thread.events.filter((e) => e.kind === 'push').length, 1);
  const merged = await w.s.j('POST', w.base + '/threads/1/merge', { token: w.owner, body: {} });
  assert.equal(merged.status, 200, merged.text);
  const t = await w.s.j('GET', w.base + '/tree', { token: w.owner });
  assert.deepEqual(t.data.items.map((i) => i.name), ['src', 'fork.txt', 'logo.bin', 'more.txt', 'README.md']);
  // upstream moves on, the fork catches up
  await w.commit(w.owner, 'main', 'upstream', [{ path: 'up.txt', content: 'u' }]);
  const sync = await w.s.j('POST', fbase + '/sync', { token: w.dev, body: {} });
  assert.deepEqual(sync.data, { status: 'moved', lane: 'main' }); // its work is in the original now, so it only moves forward
  await w.s.j('POST', fbase + '/commit', { token: w.dev, body: { lane: 'main', message: 'own', changes: [{ path: 'own.txt', content: 'o' }] } });
  await w.commit(w.owner, 'main', 'again', [{ path: 'again.txt', content: 'a' }]);
  assert.equal((await w.s.j('POST', fbase + '/sync', { token: w.dev, body: {} })).status, 409); // now both have moments of their own
});

test('a fork that has nothing of its own moves forward on sync', async () => {
  const w = await world();
  await w.s.j('POST', w.base + '/fork', { token: w.dev, body: { name: 'copy' } });
  await w.commit(w.owner, 'main', 'upstream', [{ path: 'up.txt', content: 'u' }]);
  const info = await w.s.j('GET', '/api/r/dev/copy/info', { token: w.dev });
  assert.deepEqual([info.data.fork.ahead, info.data.fork.behind], [0, 1]);
  const sync = await w.s.j('POST', '/api/r/dev/copy/sync', { token: w.dev, body: {} });
  assert.deepEqual(sync.data, { status: 'moved', lane: 'main' });
  assert.equal((await w.s.j('POST', '/api/r/dev/copy/sync', { token: w.dev, body: {} })).data.status, 'uptodate');
  const t = await w.s.j('GET', '/api/r/dev/copy/tree', { token: w.dev });
  assert.ok(t.data.items.some((i) => i.name === 'up.txt'));
  assert.equal((await w.s.j('POST', w.base + '/fork', { token: w.dev, body: { name: 'copy' } })).status, 409); // name taken
});

test('a project claimed by its bare name before addresses existed is found at owner/name', async () => {
  const w = await world();
  const id = (await w.s.kv.get('alias:owner/app')).value.id;
  await w.s.kv.delete('alias:owner/app');
  await w.s.kv.put('alias:app', { id, name: 'app' });
  await w.s.kv.put('aliasid:' + id, { name: 'app' });
  const list = await w.s.j('GET', '/api/repos', { token: w.owner });
  assert.deepEqual(list.data.map((x) => x.name), ['owner/app']);
  assert.ok(await w.s.kv.get('alias:owner/app'));
  assert.equal(await w.s.kv.get('alias:app'), null);
  assert.equal((await w.s.j('GET', w.base + '/info', { token: w.owner })).status, 200);
  assert.equal((await w.s.j('POST', '/api/repos', { token: w.owner, body: { name: 'app' } })).status, 409); // still one per person
});

test('looking up a bare-name project by address adopts it, but only for its owner', async () => {
  const w = await world();
  const id = (await w.s.kv.get('alias:owner/app')).value.id;
  await w.s.kv.delete('alias:owner/app');
  await w.s.kv.put('alias:app', { id, name: 'app' });
  assert.equal((await w.s.j('GET', '/api/r/dev/app/info', { token: w.dev })).status, 404); // not dev's
  assert.ok(await w.s.kv.get('alias:app'));
  assert.equal((await w.s.j('GET', w.base + '/info', { token: w.owner })).status, 200);
  assert.ok(await w.s.kv.get('alias:owner/app'));
});

test('activity page: profile, graph, streaks, aliases, and only what the viewer may read', async () => {
  const w = await world(); // owner made one moment, as "owner" (the author of web commits is the account name)
  const me = await w.s.j('GET', '/api/users/owner', { token: w.owner });
  assert.deepEqual([me.data.name, me.data.canEdit, me.data.profile.stack], ['owner', true, []]);
  assert.equal((await w.s.j('GET', '/api/users/owner', { token: w.dev })).data.canEdit, false);
  assert.equal((await w.s.j('GET', '/api/users/nobody', { token: w.owner })).status, 404);
  assert.equal((await w.s.j('GET', '/api/users/owner')).status, 200); // a public account can be looked at by anyone
  const act = await w.s.j('GET', '/api/users/owner/activity?tz=0', { token: w.dev });
  assert.equal(act.status, 200, act.text);
  assert.deepEqual([act.data.total, act.data.year, act.data.activeDays, act.data.current, act.data.repos.map((r) => [r.name, r.moments, r.share])], [1, 1, 1, 1, [['owner/app', 1, 100]]]);
  assert.equal(act.data.recent[0].msg, 'first');
  assert.ok(act.data.langs.length === 0 && act.data.months.length === 12 && act.data.hours.length === 7);
  // a second moment, a pull request and an issue
  await w.commit(w.owner, 'main', 'second', [{ path: 'a.js', content: 'x'.repeat(100) }]);
  await w.s.j('POST', w.base + '/threads', { token: w.owner, body: { kind: 'issue', title: 'bug' } });
  const act2 = (await w.s.j('GET', '/api/users/owner/activity?tz=-330', { token: w.owner })).data;
  assert.deepEqual([act2.total, act2.work.issues, act2.langs[0]?.name], [2, 1, 'JavaScript']);
  // somebody else's work under another name counts once it is listed as an alias
  await w.s.j('PUT', '/api/node/owner/app/people', { token: w.owner, body: { user: 'dev', role: 'write' } });
  await w.commit(w.dev, 'main', 'by dev', [{ path: 'd.txt', content: 'd' }]);
  assert.equal((await w.s.j('GET', '/api/users/dev/activity', { token: w.dev })).data.total, 1);
  assert.equal((await w.s.j('PUT', '/api/users/owner/profile', { token: w.dev, body: { bio: 'x' } })).status, 403);
  const saved = await w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body: { display: 'The Owner', bio: 'hi', stack: ['Go', ' '], aliases: ['Old Name'], setup: [{ label: 'Editor', value: 'vim' }], website: 'ftp://x' } });
  assert.equal(saved.status, 400);
  const ok = await w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body: { display: 'The Owner', bio: 'hi', stack: ['Go', ' '], aliases: ['dev'], setup: [{ label: 'Editor', value: 'vim' }] } });
  assert.deepEqual([ok.status, ok.data.stack, ok.data.setup.length], [200, ['Go'], 1]);
  assert.equal((await w.s.j('GET', '/api/users/owner/activity', { token: w.owner })).data.total, 3); // dev's moment now counts for owner
  // a stranger sees nothing of a private project
  await w.s.j('POST', '/api/repos', { token: w.owner, body: { name: 'secret' } });
  await w.s.j('POST', '/api/r/owner/secret/commit', { token: w.owner, body: { message: 'hidden', changes: [{ path: 'x', content: 'x' }] } });
  assert.equal((await w.s.j('GET', '/api/users/owner/activity', { token: w.stranger })).data.repos.some((r) => r.name === 'owner/secret'), false);
  assert.equal((await w.s.j('GET', '/api/users/owner/activity', { token: w.owner })).data.repos.some((r) => r.name === 'owner/secret'), true);
});

test('a project in your own space with no address at all is listed and healed', async () => {
  const w = await world();
  const id = (await w.s.kv.get('alias:owner/app')).value.id;
  await w.s.kv.delete('alias:owner/app');
  await w.s.kv.delete('aliasid:' + id);
  assert.equal((await w.s.j('GET', w.base + '/info', { token: w.owner })).status, 200); // reachable by its place
  assert.ok(await w.s.kv.get('alias:owner/app')); // and now it has its address
  await w.s.kv.delete('alias:owner/app');
  assert.deepEqual((await w.s.j('GET', '/api/repos', { token: w.owner })).data.map((x) => x.name), ['owner/app']);
});

test('a private account says so, blocks public projects with a clear reason, and can be made public', async () => {
  const w = await world();
  assert.equal((await w.s.j('GET', '/api/me', { token: w.owner })).data.space, 'public'); // new accounts start public (projects start private)
  assert.equal((await w.s.j('GET', '/api/me')).data.space, undefined);
  assert.equal((await w.s.j('PUT', '/api/node/owner/visibility', { token: w.owner, body: { visibility: 'private' } })).status, 200);
  assert.equal((await w.s.j('GET', '/api/me', { token: w.owner })).data.space, 'private');
  assert.equal((await w.s.j('GET', w.base + '/info')).status, 404); // the public project is hidden now
  await w.s.j('POST', '/api/repos', { token: w.owner, body: { name: 'other' } });
  const no = await w.s.j('PUT', '/api/node/owner/other/visibility', { token: w.owner, body: { visibility: 'public' } });
  assert.equal(no.status, 409);
  assert.match(no.data.error, /account is private/);
  assert.equal((await w.s.j('PUT', '/api/node/owner/visibility', { token: w.dev, body: { visibility: 'public' } })).status, 404); // not theirs
  assert.equal((await w.s.j('PUT', '/api/node/owner/visibility', { token: w.owner, body: { visibility: 'public' } })).status, 200);
  assert.equal((await w.s.j('PUT', '/api/node/owner/other/visibility', { token: w.owner, body: { visibility: 'public' } })).status, 200);
  assert.equal((await w.s.j('GET', '/api/r/owner/other/info')).status, 200);
});

test('erase for good: the owner erases a deleted project and its history now; nobody else can', async () => {
  const w = await world();
  assert.equal((await w.s.j('DELETE', '/api/r/owner/app?confirm=owner/app', { token: w.owner })).status, 200);
  const trash = (await w.s.j('GET', '/api/trash', { token: w.owner })).data;
  assert.equal(trash.length, 1);
  const id = trash[0].id;
  assert.equal((await w.s.j('DELETE', '/api/trash/' + id, { token: w.dev })).status, 404);
  assert.equal((await w.s.j('DELETE', '/api/trash/' + id)).status, 401);
  assert.equal((await w.s.j('DELETE', '/api/trash/' + id, { token: w.owner })).status, 200);
  assert.deepEqual((await w.s.j('GET', '/api/trash', { token: w.owner })).data, []);
  assert.equal((await w.s.j('POST', '/api/trash/' + id + '/restore', { token: w.owner, body: {} })).status, 404);
  assert.equal((await w.s.j('DELETE', '/api/trash/' + id, { token: w.owner })).status, 404);
  assert.deepEqual([...await w.s.blobs.keys()].filter((k) => k.startsWith('r/')), []); // its stored history is gone
  assert.equal((await w.s.j('POST', '/api/repos', { token: w.owner, body: { name: 'app' } })).status, 201); // the name is free again
});

test('pinning accepts the web app\'s request, and rejects nonsense', async () => {
  const w = await world();
  const pin = (body, token = w.owner) => w.s.j('PUT', w.base + '/pin', { token, body });
  assert.deepEqual((await pin({ pinned: true })).data, { pinned: true });
  assert.equal((await w.s.j('GET', '/api/repos', { token: w.owner })).data[0].meta.featured, true);
  assert.deepEqual((await pin({ Pinned: false })).data, { pinned: false });
  assert.equal((await pin({ pinned: 'yes' })).status, 400);
  assert.notEqual((await pin({ pinned: true }, w.dev)).status, 200);
});

test('a public account shows its profile and stats to anyone; a private one shows nothing', async () => {
  const w = await world();
  await w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body: { display: 'Ola Owner', bio: 'I build <b>things</b>', location: 'Pune', website: 'https://owner.example', stack: ['Go', 'JS'], aliases: ['Secret Alias'], setup: [{ label: 'Editor', value: 'vim' }], theme: 'dracula', surface: 'glass' } });
  const anon = await w.s.j('GET', '/api/users/owner');
  assert.equal(anon.status, 200);
  assert.deepEqual([anon.data.profile.display, anon.data.profile.stack, anon.data.profile.aliases, anon.data.canEdit], ['Ola Owner', ['Go', 'JS'], [], false]);
  assert.deepEqual((await w.s.j('GET', '/api/users/owner', { token: w.owner })).data.profile.aliases, ['Secret Alias']); // only you see them
  const act = await w.s.j('GET', '/api/users/owner/activity?tz=0');
  assert.deepEqual([act.status, act.data.total >= 1], [200, true]);
  // the public page carries the details and the numbers
  const page = await (await w.s.call('GET', '/u/owner')).text();
  assert.match(page, /<title>@owner · pry<\/title>/); // the handle, with "pry" beside it
  assert.match(page, /<meta property="og:description" content="I build &lt;b&gt;things&lt;\/b&gt;">/); // the person's own about text
  assert.match(page, /<meta property="og:image" content="https?:\/\/[^"]+\/u\/owner\/card\.png">/);
  assert.match(page, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(page, /--bg:#21222C/); // wears the theme its owner chose
  assert.deepEqual([anon.data.profile.theme, anon.data.profile.surface], ['dracula', 'glass']);
  assert.match(page, /Pune/);
  assert.match(page, /I build &lt;b&gt;things&lt;\/b&gt;/);
  assert.match(page, /rel="me nofollow ugc noopener"/);
  assert.match(page, /moments saved across public projects/);
  assert.match(page, /"knowsAbout":\["Go","JS"\]/);
  assert.ok(!page.includes('Secret Alias'));
  // private account: nothing for people who are not signed in, still there for those who are
  await w.s.j('PUT', '/api/node/owner/visibility', { token: w.owner, body: { visibility: 'private' } });
  assert.equal((await w.s.j('GET', '/api/users/owner')).status, 404);
  assert.equal((await w.s.j('GET', '/api/users/owner/activity')).status, 404);
  assert.equal((await w.s.call('GET', '/u/owner')).status, 404);
  assert.equal((await w.s.j('GET', '/api/users/owner', { token: w.dev })).status, 200);
});

test('a profile only accepts themes and surfaces the app knows', async () => {
  const w = await world();
  const put = (body) => w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body });
  assert.equal((await put({ theme: 'hotdog' })).status, 400);
  assert.equal((await put({ surface: 'chrome' })).status, 400);
  assert.equal((await put({ theme: 'blueprint' })).status, 403); // private to its owner, not to whoever asks
  assert.equal((await put({ theme: 'nord', surface: 'soft' })).status, 200);
  assert.equal((await put({})).status, 200); // leaving them out is the default look
  assert.deepEqual([(await w.s.j('GET', '/api/users/owner')).data.profile.theme, (await w.s.j('GET', '/api/users/owner')).data.profile.surface], ['', '']);
});

test('visitors who are not signed in can browse public folders and public projects, and nothing else', async () => {
  const w = await world(); // owner/app is public, in the owner's own space
  await w.s.j('POST', '/api/folders', { token: w.owner, body: { name: 'team', visibility: 'public' } });
  await w.s.j('POST', '/api/repos', { token: w.owner, body: { parent: 'team', name: 'site', visibility: 'public' } });
  await w.s.j('POST', '/api/repos', { token: w.owner, body: { parent: 'team', name: 'hidden', visibility: 'private' } });
  await w.s.j('POST', '/api/folders', { token: w.owner, body: { name: 'closed', visibility: 'private' } });
  await w.s.j('POST', '/api/repos', { token: w.owner, body: { name: 'mine' } }); // private, own space
  const open = (await w.s.j('GET', '/api/explore')).data;
  assert.deepEqual(open.folders, [{ path: 'team', name: 'team', kind: 'folder', visibility: 'public', projects: 1 }]);
  assert.deepEqual(open.projects.map((p) => p.path), ['owner/app']);
  // and the folder itself opens for them, showing only its public project
  const node = await w.s.j('GET', '/api/node/team');
  assert.equal(node.status, 200);
  assert.deepEqual(node.data.children.map((c) => c.name), ['site']);
  assert.equal((await w.s.j('GET', '/api/node/closed')).status, 404);
  assert.equal(JSON.stringify(open).includes('hidden') || JSON.stringify(open).includes('closed') || JSON.stringify(open).includes('mine'), false);
});

test('the blueprint theme belongs to one account only', async () => {
  const { themeAllowed } = await import('../../web-src/src/themes.js');
  assert.equal(themeAllowed('blueprint', 'debarjunthakur'), true);
  assert.equal(themeAllowed('blueprint', 'DebarjunThakur'), true);
  assert.equal(themeAllowed('blueprint', 'someone'), false);
  assert.equal(themeAllowed('nord', 'someone'), true);
});
