// End to end: the real `pry` binary against the real server code. Covers connect, `pry push` (everything in the local hub),
// clone, pull, folders and per-project privacy, exactly as on the local server: flat project names, folders only group.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const root = resolve(import.meta.dirname, '../../..');
const work = mkdtempSync(join(tmpdir(), 'pry-e2e-'));
const exe = join(work, process.platform === 'win32' ? 'pry.exe' : 'pry');
let goOk = true;
try { execFileSync('go', ['build', '-o', exe, './cmd/pry'], { cwd: root, stdio: 'pipe' }); } catch { goOk = false; }

const ADMIN = 'deployer-token-0123456789';
let srv;
const homes = {};

function pry(user, cwd, ...args) {
  homes[user] ??= mkdtempSync(join(work, 'home-' + user + '-'));
  const r = spawnSync(exe, args, { cwd, encoding: 'utf8', env: { ...process.env, PRY_HOME: homes[user], USERNAME: user, USER: user, PRY_TOKEN: '' } });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}
const must = (r, what) => assert.ok(r.ok, `${what} failed: ${r.out}`);
// A project in the user's local hub: `pry init` + `pry save`, which is what makes it part of "everything" for `pry push`.
function project(user, name, files) {
  const dir = join(work, `p-${user}-${name}`);
  mkdirSync(dir, { recursive: true });
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), c); }
  must(pry(user, dir, 'init', name), 'init ' + name);
  must(pry(user, dir, 'save', '-m', 'first'), 'save ' + name);
  return dir;
}
function clone(user, name) {
  const dir = mkdtempSync(join(work, 'c-' + user + '-'));
  const r = pry(user, dir, 'clone', `${srv.url}/r/${name}`, 'out');
  return { ...r, dir: join(dir, 'out') };
}

let child;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
test.before(async () => {
  if (!goOk) return;
  const port = await freePort();
  child = spawn(process.execPath, [{ vercel: 'test/e2e/vercel-server.mjs', netlify: 'test/e2e/netlify-server.mjs' }[process.env.E2E_SERVER] || 'adapters/node.js'], { cwd: resolve(import.meta.dirname, '../..'), env: { ...process.env, PRY_ADMIN_TOKEN: ADMIN, PORT: String(port) }, stdio: 'pipe' });
  await new Promise((ok, bad) => { child.stdout.on('data', (d) => /on http/.test(String(d)) && ok()); child.on('exit', () => bad(new Error('server exited'))); setTimeout(() => bad(new Error('server did not start')), 10000); });
  srv = { url: `http://127.0.0.1:${port}` };
});
test.after(() => { child?.kill(); rmSync(work, { recursive: true, force: true }); });

const skip = () => !goOk && 'go toolchain not available';

test('connect: signup, status, wrong server, bad token', { skip: skip() }, async () => {
  for (const u of ['ann', 'bob', 'carol']) {
    const r = pry(u, work, 'connect', srv.url, '--signup', u);
    must(r, 'connect --signup ' + u);
    assert.ok(/\n\s{4}(\S{30,})\n/.exec(r.out)?.[1], 'token is printed once');
  }
  must(pry('ann', work, 'connect'), 'status');
  assert.match(pry('ann', work, 'connect', srv.url, 'not-a-token').out, /isn't valid/);
  must(pry('ann', work, 'connect'), 'status after a failed connect');
  assert.match(pry('ann', work, 'connect', `http://127.0.0.1:${await freePort()}`).out, /can't use|not reachable/);
  assert.match(pry('ann', work, 'connect', 'http://example.com', 'x').out, /plain http|https/);
});

test('one `pry push` sends every project in the local hub; clone and pull work (3 MB binary included)', { skip: skip() }, () => {
  const big = randomBytes(3_000_000);
  const dir = project('ann', 'proj1', { 'a.txt': 'hello\n', 'sub/b.txt': 'x\n', 'big.bin': big });
  project('ann', 'mine', { 'secret.txt': 'top secret\n' });
  const sent = pry('ann', work, 'push'); // from anywhere, no arguments
  must(sent, 'push everything');
  assert.match(sent.out, /sending 2 projects/);
  assert.match(sent.out, /proj1/); assert.match(sent.out, /mine/);
  assert.match(sent.out, /all 2 done/);
  const c = clone('ann', 'ann/proj1');
  must(c, 'clone');
  assert.ok(readFileSync(join(c.dir, 'big.bin')).equals(big));
  assert.equal(readFileSync(join(c.dir, 'a.txt'), 'utf8'), 'hello\n');
  writeFileSync(join(dir, 'a.txt'), 'hello again\n');
  must(pry('ann', dir, 'save', '-m', 'second'), 'save');
  const again = pry('ann', work, 'push');
  must(again, 'second push');
  assert.match(again.out, /mine.*already up to date/);
  must(pry('ann', c.dir, 'pull'), 'pull');
  assert.equal(readFileSync(join(c.dir, 'a.txt'), 'utf8'), 'hello again\n');
});

test('a private project is invisible to others, and looks exactly like a missing one', { skip: skip() }, () => {
  const b = clone('bob', 'ann/mine');
  assert.ok(!b.ok);
  assert.ok(!existsSync(join(b.dir, 'secret.txt')));
  const missing = clone('bob', 'ann/does-not-exist');
  assert.equal(b.out.replace(/mine/g, 'X'), missing.out.replace(/does-not-exist/g, 'X'));
});

test('folders: add people once, add existing projects, hide one project, add an outsider, delete the folder', { skip: skip() }, () => {
  must(pry('ann', work, 'folder', 'new', 'team'), 'folder new');
  must(pry('ann', work, 'folder', 'add', 'team', 'bob', 'write'), 'add bob');
  must(pry('ann', work, 'folder', 'add', 'team', 'carol', 'read'), 'add carol');
  project('ann', 'app', { 'app.txt': 'shared\n' });
  project('ann', 'secret', { 'plan.txt': 'layoffs\n' });
  must(pry('ann', work, 'push'), 'push everything');
  // existing projects go into the folder; they take the folder's people
  must(pry('ann', work, 'repo', 'move', 'app', 'team'), 'move app into team');
  must(pry('ann', work, 'repo', 'move', 'secret', 'team'), 'move secret into team');
  for (const u of ['bob', 'carol']) must(clone(u, 'ann/app'), u + ' clones app');
  // hide one project from the folder's people (the junior), but keep it for the experienced worker
  must(pry('ann', work, 'repo', 'visibility', 'secret', 'private'), 'make secret private');
  assert.ok(!clone('carol', 'ann/secret').ok, 'carol is shut out of the private project');
  assert.ok(!clone('bob', 'ann/secret').ok, 'being in the folder is not enough for a private project');
  must(pry('ann', work, 'repo', 'add', 'secret', 'bob', 'write'), 'add bob to the project');
  const b = clone('bob', 'ann/secret');
  must(b, 'bob now clones it');
  assert.equal(readFileSync(join(b.dir, 'plan.txt'), 'utf8'), 'layoffs\n');
  assert.ok(!clone('carol', 'ann/secret').ok, 'carol still cannot');
  assert.ok(!pry('carol', work, 'repo', 'add', 'secret', 'carol', 'admin').ok, 'carol cannot grant herself access');
  // bob (write) can push to app, carol (read) cannot
  const bc = clone('bob', 'ann/app');
  writeFileSync(join(bc.dir, 'new.txt'), 'from bob\n');
  must(pry('bob', bc.dir, 'save', '-m', 'bob'), 'bob save');
  must(pry('bob', bc.dir, 'push'), 'bob pushes the project he cloned');
  const cc = clone('carol', 'ann/app');
  writeFileSync(join(cc.dir, 'x.txt'), 'nope\n');
  must(pry('carol', cc.dir, 'save', '-m', 'carol'), 'carol save');
  assert.ok(!pry('carol', cc.dir, 'push').ok, 'a reader cannot push');
  assert.ok(!pry('bob', work, 'folder', 'delete', 'team').ok, 'a writer cannot delete the folder');
  // deleting the folder keeps the projects (private, in ann's space) and removes the others' access
  must(pry('ann', work, 'folder', 'delete', 'team'), 'delete folder');
  must(clone('ann', 'ann/app'), 'ann still has app');
  assert.ok(!clone('bob', 'ann/app').ok, 'the folder is gone, so is the access it gave');
});

test('public folder: anyone can clone without an account; a private project inside stays private', { skip: skip() }, () => {
  must(pry('ann', work, 'folder', 'new', 'open', '--public'), 'public folder');
  project('ann', 'site', { 'index.txt': 'welcome\n' });
  project('ann', 'draft', { 'draft.txt': 'draft\n' });
  // `app` has a commit from bob that ann's hub does not have, so it is reported (pull first) and the others still go up
  const sent = pry('ann', work, 'push');
  assert.ok(!sent.ok && /app: the remote's "main" has moments you don't have/.test(sent.out), sent.out);
  assert.match(sent.out, /site/); assert.match(sent.out, /draft/);
  must(pry('ann', work, 'repo', 'move', 'site', 'open'), 'move site');
  must(pry('ann', work, 'repo', 'move', 'draft', 'open'), 'move draft');
  must(pry('ann', work, 'repo', 'visibility', 'draft', 'private'), 'private');
  const anon = clone('nobody', 'ann/site');
  must(anon, 'anonymous clone of a public project');
  assert.equal(readFileSync(join(anon.dir, 'index.txt'), 'utf8'), 'welcome\n');
  assert.ok(!clone('nobody', 'ann/draft').ok, 'a private project in a public folder is not readable');
});
