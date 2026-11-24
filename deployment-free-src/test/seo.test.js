// What search engines and AI assistants see: robots, sitemap, llms.txt, and the public pages, and never a private thing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from './helpers.js';

async function world(config) {
  const s = makeServer(config);
  const owner = await s.signup('owner');
  const mk = async (name, visibility, description) => {
    assert.equal((await s.j('POST', '/api/repos', { token: owner, body: { name, visibility } })).status, 201);
    const m = (await s.j('GET', `/api/r/owner/${name}/meta`, { token: owner })).data;
    await s.j('PUT', `/api/r/owner/${name}/meta`, { token: owner, body: { ...m, description, topics: ['cli', 'notes'], license: 'MIT' } });
  };
  await mk('open', 'public', 'A public <b>project</b> & more');
  await mk('secret', 'private', 'TOP SECRET plans');
  await s.j('POST', '/api/r/owner/open/commit', { token: owner, body: { lane: 'main', message: 'first <script>', changes: [
    { path: 'README.md', content: '# Open\n\nHello **world** with `code` and [a link](https://example.com) and [bad](javascript:alert(1)).\n\n- one\n- two\n\n```\n<script>alert(1)</script>\n```\n' },
    { path: 'src/a.js', content: 'x' }] } });
  await s.j('POST', '/api/r/owner/secret/commit', { token: owner, body: { lane: 'main', message: 'hidden', changes: [{ path: 'README.md', content: 'TOP SECRET plans' }] } });
  const get = (path) => s.call('GET', path, { headers: { host: 'pry.test' } });
  return { s, owner, get };
}
const body = async (r) => r.text();

test('robots.txt opens the site to search and AI crawlers, keeps them out of the API, and points at the sitemap', async () => {
  const w = await world();
  const r = await w.get('/robots.txt');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/plain/);
  const t = await body(r);
  assert.match(t, /User-agent: \*\nAllow: \/\nDisallow: \/api\//);
  assert.match(t, /User-agent: GPTBot\nAllow: \//);
  assert.match(t, /User-agent: ClaudeBot/);
  assert.match(t, /Sitemap: https:\/\/pry\.test\/sitemap\.xml/);
});

test('sitemap.xml lists only public projects and the people who have them', async () => {
  const w = await world();
  const t = await body(await w.get('/sitemap.xml'));
  assert.match(t, /<loc>https:\/\/pry\.test\/<\/loc>/);
  assert.match(t, /<loc>https:\/\/pry\.test\/p\/owner\/open<\/loc>/);
  assert.match(t, /<loc>https:\/\/pry\.test\/u\/owner<\/loc>/);
  assert.match(t, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  assert.ok(!t.includes('secret'));
});

test('llms.txt explains the site and lists public projects, not private ones', async () => {
  const w = await world();
  const t = await body(await w.get('/llms.txt'));
  assert.match(t, /^# test/);
  assert.match(t, /pry clone https:\/\/pry\.test\/r\/owner\/name/);
  assert.match(t, /\[owner\/open\]\(https:\/\/pry\.test\/p\/owner\/open\)/);
  assert.ok(!t.includes('secret') && !t.includes('TOP SECRET'));
});

test('a public project has a real page: title, description, canonical, social tags, structured data, readme, files', async () => {
  const w = await world();
  const r = await w.get('/p/owner/open');
  assert.equal(r.status, 200);
  const h = await body(r);
  assert.match(h, /<title>owner\/open: A public &lt;b&gt;project&lt;\/b&gt; &amp; more \| test<\/title>/);
  assert.match(h, /<link rel="canonical" href="https:\/\/pry\.test\/p\/owner\/open">/);
  assert.match(h, /<meta property="og:image" content="https:\/\/pry\.test\/p\/owner\/open\/card\.png">/);
  assert.match(h, /<meta name="robots" content="index, follow/);
  assert.match(h, /"@type":"SoftwareSourceCode"/);
  assert.match(h, /"@type":"BreadcrumbList"/);
  assert.match(h, /"license":"MIT"/);
  assert.match(h, /<h1>open<\/h1>/);
  assert.match(h, /<strong>world<\/strong>/);
  assert.match(h, /<a href="https:\/\/example\.com" rel="nofollow ugc noopener">a link<\/a>/);
  assert.match(h, /<li>one<\/li>/);
  assert.match(h, /src\/|📁 src\//);
  assert.match(h, /pry clone https:\/\/pry\.test\/r\/owner\/open/);
  assert.match(r.headers.get('cache-control'), /s-maxage/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
});

test('user text can never become markup or script on those pages', async () => {
  const w = await world();
  const h = await body(await w.get('/p/owner/open'));
  assert.ok(!/<script>alert/.test(h) && !h.includes('<b>project</b>') && !/href="javascript/i.test(h));
  assert.ok(h.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  // structured data is a data block: "</script>" inside it cannot end it
  const ldBlocks = h.match(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g);
  assert.equal(ldBlocks.length, 2);
  for (const b of ldBlocks) JSON.parse(b.replace(/^<script[^>]*>|<\/script>$/g, ''));
  assert.equal((h.match(/<script/g) || []).length, 2);
});

test('a private, missing or trashed project is the same 404, and says nothing', async () => {
  const w = await world();
  const priv = await w.get('/p/owner/secret');
  const none = await w.get('/p/owner/nothing');
  assert.equal(priv.status, 404);
  assert.equal(none.status, 404);
  assert.equal(await body(priv), await body(none));
  assert.match(await body(await w.get('/p/owner/secret')), /noindex/);
  assert.ok(!(await body(await w.get('/p/owner/secret'))).includes('TOP SECRET'));
  await w.s.j('DELETE', '/api/r/owner/open?confirm=owner/open', { token: w.owner });
  assert.equal((await w.get('/p/owner/open')).status, 404);
  assert.ok(!(await body(await w.get('/sitemap.xml'))).includes('/p/owner/open'));
});

test('a person page lists public projects only, and exists only for people who have one', async () => {
  const w = await world();
  const h = await body(await w.get('/u/owner'));
  assert.match(h, /href="\/p\/owner\/open"/);
  assert.ok(!h.includes('secret'));
  assert.match(h, /"@type":"ProfilePage"/);
  assert.equal((await w.get('/u/nobody')).status, 404);
  await w.s.signup('quiet');
  assert.equal((await w.get('/u/quiet')).status, 404);
});

test('share cards exist only for public people and projects', async () => {
  const w = await world();
  for (const p of ['/u/nobody/card.png', '/p/owner/secret/card.png', '/p/owner/nothing/card.png']) assert.equal((await w.get(p)).status, 404, p);
  // a public project draws (or, where the drawing engine is not bundled, falls back to the plain glyph, never an error)
  const r = await w.get('/p/owner/open/card.png');
  assert.ok(r.status === 200 ? r.headers.get('content-type') === 'image/png' : r.status === 302 && r.headers.get('location') === '/pry-share.png', String(r.status));
});

test('the API is never a search result, and odd addresses do not break the pages', async () => {
  const w = await world();
  assert.equal((await w.s.call('GET', '/api/ping')).headers.get('x-robots-tag'), 'noindex, nofollow');
  for (const p of ['/p/%E0%A4%A', '/p/owner', '/p/a/b/c', '/u/%zz', '/nothing-here']) {
    const r = await w.get(p);
    assert.ok([404].includes(r.status), p + ' ' + r.status);
  }
  assert.equal((await w.s.call('POST', '/p/owner/open')).status, 404);
});
