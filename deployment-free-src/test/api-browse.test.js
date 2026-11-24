import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer, snapshot, push, NOT_FOUND_BODY } from './helpers.js';
import { diffLines, hunks } from '../core/api/browse.js';

const BIN = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);

async function world() {
  const s = makeServer();
  const owner = await s.signup('owner');
  const stranger = await s.signup('stranger');
  await s.j('POST', '/api/folders', { token: owner, body: { name: 'team' } });
  await s.j('POST', '/api/repos', { token: owner, body: { parent: 'team', name: 'app' } });
  const one = snapshot({ 'README.md': '# hi\n', 'src/main.go': 'package main\n', 'big.txt': ['first chunk|', 'second chunk'] }, { time: 10, msg: 'first' });
  const c1 = await push(s, owner, 'team/app', one);
  const two = snapshot({ 'README.md': '# hi\nmore\n', 'src/main.go': 'package main\n', 'big.txt': ['first chunk|', 'second chunk'], 'logo.bin': BIN, 'page.html': '<script>alert(1)</script>', 'docs/guide.md': 'g' },
    { parents: [c1], time: 20, msg: 'second' });
  const c2 = await push(s, owner, 'team/app', two, { old: c1 });
  return { s, owner, stranger, c1, c2, base: '/api/r/team/app/-' };
}

test('tree lists dirs first then files, with readme and docs', async () => {
  const { s, owner, c2, base } = await world();
  const r = await s.j('GET', base + '/tree', { token: owner });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.commit, c2);
  assert.equal(r.data.path, '');
  assert.deepEqual(r.data.items.map((i) => [i.name, i.dir]), [['docs', true], ['src', true], ['big.txt', false], ['logo.bin', false], ['page.html', false], ['README.md', false]]);
  assert.equal(r.data.items.find((i) => i.name === 'big.txt').size, 'first chunk|second chunk'.length);
  assert.equal(r.data.readme, 'README.md');
  assert.deepEqual(r.data.docs, ['README.md', 'docs/guide.md']);
  const sub = await s.j('GET', base + '/tree?path=src', { token: owner });
  assert.deepEqual(sub.data.items.map((i) => i.name), ['main.go']);
  assert.equal(sub.data.path, 'src');
  const old = await s.j('GET', base + '/tree?ref=main~1', { token: owner });
  assert.equal(old.data.items.length, 3);
  const lane = await s.j('GET', base + '/tree?lane=main', { token: owner });
  assert.equal(lane.data.commit, c2);
  assert.equal((await s.j('GET', base + '/tree?path=nope', { token: owner })).status, 404);
});

test('file returns exact bytes of a two-chunk file as text/plain', async () => {
  const { s, owner, base } = await world();
  const r = await s.call('GET', base + '/file?path=big.txt', { token: owner });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'first chunk|second chunk');
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r.headers.get('x-pry-size'), '24');
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('HTML is served as text/plain with a sandbox CSP; binary as attachment', async () => {
  const { s, owner, base } = await world();
  const html = await s.call('GET', base + '/file?path=page.html', { token: owner });
  assert.equal(html.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(html.headers.get('content-security-policy'), /sandbox/);
  const bin = await s.call('GET', base + '/file?path=logo.bin', { token: owner });
  assert.equal(bin.headers.get('content-type'), 'application/octet-stream');
  assert.equal(bin.headers.get('x-pry-binary'), '1');
  assert.match(bin.headers.get('content-disposition'), /^attachment/);
  assert.equal(bin.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await bin.arrayBuffer()), BIN);
  const dl = await s.call('GET', base + '/file?path=README.md&dl=1', { token: owner });
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="README.md"/);
});

test('log lists moments newest first; n/limit clamped; path history', async () => {
  const { s, owner, c1, c2, base } = await world();
  const r = await s.j('GET', base + '/log', { token: owner });
  assert.deepEqual(r.data.items.map((i) => i.id), [c2, c1]);
  assert.deepEqual(r.data.items[0], { id: c2, parents: [c1], author: 'a', time: 20, msg: 'second' });
  assert.deepEqual((await s.j('GET', base + '/log?n=1', { token: owner })).data.items.map((i) => i.id), [c2]);
  assert.deepEqual((await s.j('GET', base + '/log?limit=1&skip=1', { token: owner })).data.items.map((i) => i.id), [c1]);
  assert.equal((await s.j('GET', base + '/log?limit=99999', { token: owner })).status, 200);
  assert.deepEqual((await s.j('GET', base + '/log?path=src/main.go', { token: owner })).data.items.map((i) => i.id), [c1]);
  assert.deepEqual((await s.j('GET', base + '/log?path=README.md', { token: owner })).data.items.map((i) => i.id), [c2, c1]);
});

test('moment returns the diff in the Go shape', async () => {
  const { s, owner, c1, c2, base } = await world();
  const r = await s.j('GET', `${base}/moment/${c2}`, { token: owner });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.moment.id, c2);
  assert.equal(r.data.changed, 4);
  assert.equal(r.data.truncated, false);
  const readme = r.data.files.find((f) => f.path === 'README.md');
  assert.deepEqual(readme, { path: 'README.md', kind: 'modified', add: 1, del: 0, hunks: [{ os: 1, ol: 1, ns: 1, nl: 2, lines: [{ t: '=', s: '# hi' }, { t: '+', s: 'more' }] }] });
  assert.equal(r.data.files.find((f) => f.path === 'logo.bin').binary, true);
  assert.equal(r.data.files.find((f) => f.path === 'docs/guide.md').kind, 'added');
  const first = await s.j('GET', `${base}/moment/${c1}`, { token: owner });
  assert.equal(first.data.changed, 3);
  assert.equal((await s.j('GET', `${base}/moment/main`, { token: owner })).data.moment.id, c2);
  assert.equal((await s.j('GET', `${base}/moment/${'e'.repeat(64)}`, { token: owner })).status, 404);
});

test('tree?last=1 gives each file and folder its newest moment', async () => {
  const { s, owner, c1, c2, base } = await world();
  const r = await s.j('GET', base + '/tree?last=1', { token: owner });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.last.src.id, c1); // nothing in src/ changed in the second moment
  assert.equal(r.data.last.docs.id, c2); // the folder was added in the second moment
  assert.equal(r.data.last['README.md'].id, c2);
  assert.equal(r.data.last['big.txt'].id, c1);
  assert.equal(r.data.last['big.txt'].msg, 'first');
  assert.equal((await s.j('GET', base + '/tree', { token: owner })).data.last, undefined);
});

test('about detects from the files and the project card carries .pryabout', async () => {
  const { s, owner } = await world();
  await s.j('POST', '/api/repos', { token: owner, body: { parent: 'team', name: 'aboutproj' } });
  await push(s, owner, 'team/aboutproj', snapshot({
    'package.json': JSON.stringify({ description: 'A small notes app', dependencies: { react: '1' } }),
    'src/a.js': 'x',
    '.pryabout': 'description: Hand written\ntech: Go, docker\n',
  }, { time: 10, msg: 'first' }));
  const a = await s.j('GET', '/api/r/team/aboutproj/-/about', { token: owner });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.data.description, 'A small notes app');
  assert.ok(a.data.tech.includes('react') && a.data.tech.includes('node') && a.data.tech.includes('javascript'));
  const info = await s.j('GET', '/api/r/team/aboutproj/-/info', { token: owner });
  assert.deepEqual(info.data.card.about, { description: 'Hand written', tech: ['go', 'docker'] });
});

test('info card', async () => {
  const { s, owner, c2, base } = await world();
  const r = await s.j('GET', base + '/info', { token: owner });
  assert.equal(r.data.card.name, 'owner/app');
  assert.equal(r.data.card.access, 'admin');
  assert.equal(r.data.card.empty, false);
  assert.equal(r.data.card.lanes, 1);
  assert.equal(r.data.card.last.id, c2);
  assert.ok(r.data.card.stored > 0);
  assert.deepEqual(r.data.refs.lanes, { main: c2 });
  assert.deepEqual(r.data.user, { name: 'owner', role: 'member' });
});

test('path with .. or NUL => 400; empty repo => 404 with a message', async () => {
  const { s, owner, base } = await world();
  for (const p of ['../x', 'src/../../x', 'a/./b', '.git/config', 'a%00b', '..%5Cx']) {
    assert.equal((await s.j('GET', `${base}/file?path=${p}`, { token: owner })).status, 400, p);
    assert.equal((await s.j('GET', `${base}/tree?path=${p}`, { token: owner })).status, 400, p);
  }
  await s.j('POST', '/api/repos', { token: owner, body: { parent: 'team', name: 'empty' } });
  const e = await s.j('GET', '/api/r/team/empty/-/tree', { token: owner });
  assert.equal(e.status, 404);
  assert.notEqual(e.text, NOT_FOUND_BODY);
});

test('invisible repo => identical 404 on every browse route', async () => {
  const { s, stranger, c2, base } = await world();
  for (const v of ['tree', 'file?path=big.txt', 'log', `moment/${c2}`, 'info']) {
    for (const tok of [stranger, undefined]) {
      const a = await s.j('GET', `${base}/${v}`, { token: tok });
      const b = await s.j('GET', `/api/r/team/missing/-/${v}`, { token: tok });
      assert.equal(a.text, NOT_FOUND_BODY, v);
      assert.equal(b.text, NOT_FOUND_BODY, v);
    }
  }
});

test('line diff port matches Go Hunks on a small case', () => {
  const ops = diffLines(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], ['a', 'b', 'c', 'X', 'e', 'f', 'g', 'h', 'i', 'j']);
  assert.deepEqual(hunks(ops, 3), [{ os: 1, ol: 7, ns: 1, nl: 7, lines: [
    { t: '=', s: 'a' }, { t: '=', s: 'b' }, { t: '=', s: 'c' }, { t: '-', s: 'd' }, { t: '+', s: 'X' }, { t: '=', s: 'e' }, { t: '=', s: 'f' }, { t: '=', s: 'g' }] }]);
});
