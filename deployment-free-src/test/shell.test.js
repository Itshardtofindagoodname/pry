// A shared link opens the app itself, already in the owner's colours, and the site has one look of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from './helpers.js';

const SHELL = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pry</title><meta name="description" content="old"><meta property="og:title" content="old"><link rel="stylesheet" href="/app.css"></head><body><div id="app"><span class="skel"></span></div><noscript>old text</noscript><script type="module" src="/app.js"></script></body></html>';
const profile = (extra) => ({ display: '', bio: '', location: '', website: '', stack: [], setup: [], ...extra });

async function world(config) {
  const s = makeServer(config);
  const owner = await s.signup('owner');
  assert.equal((await s.j('POST', '/api/repos', { token: owner, body: { name: 'open', visibility: 'public' } })).status, 201);
  return { s, owner, get: (path) => s.call('GET', path, { headers: { host: 'pry.test' } }) };
}

test('a shared link opens the app, in the owner\'s theme, with the preview tags and no stand-in page', async () => {
  const w = await world({ shell: SHELL });
  await w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body: profile({ display: 'Ann', bio: 'I build ledgers.', theme: 'nord', surface: 'glass' }) });
  const r = await w.get('/u/owner');
  const h = await r.text();
  assert.equal(r.status, 200);
  assert.match(h, /<div id="app"><span class="skel">/);
  assert.match(h, /<script type="module" src="\/app\.js">/);
  assert.match(h, /<html lang="en" data-mode="dark" data-theme="nord" data-surface="glass">/);
  assert.match(h, /<style id="owner-look">:root\{[^}]*#2e3440/i);
  assert.match(h, /<title>@owner · pry<\/title>/);
  assert.match(h, /<meta property="og:description" content="I build ledgers\.">/);
  assert.match(h, /<meta property="og:image" content="https:\/\/pry\.test\/u\/owner\/card\.png">/);
  assert.equal((h.match(/<title>/g) || []).length, 1);
  assert.doesNotMatch(h, /content="old"/);
  assert.doesNotMatch(h, /activity graph|Open the app/i);
  assert.match(h, /<noscript><main>[\s\S]*<h1>Ann<\/h1>/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
});

test('the site\'s look is its first account\'s theme, for everyone', async () => {
  const w = await world();
  assert.equal((await w.s.j('GET', '/api/me')).data.org.look, undefined, 'nothing chosen yet');
  await w.s.j('PUT', '/api/users/owner/profile', { token: w.owner, body: profile({ theme: 'dracula', surface: 'soft' }) });
  assert.deepEqual((await w.s.j('GET', '/api/me')).data.org.look, { theme: 'dracula', surface: 'soft' });
  const other = await w.s.signup('later');
  await w.s.j('PUT', '/api/users/later/profile', { token: other, body: profile({ theme: 'nord', surface: 'flat' }) });
  assert.deepEqual((await w.s.j('GET', '/api/me', { token: other })).data.org.look, { theme: 'dracula', surface: 'soft' }, 'a later account does not take the site over');
});

test('the home page link preview is the logo picture, with an absolute address', async () => {
  const w = await world({ shell: SHELL });
  const h = await (await w.get('/')).text();
  assert.match(h, /<meta property="og:image" content="https:\/\/pry\.test\/pry-share\.png">/);
  assert.match(h, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(h, /<meta property="og:image:width" content="1200">/);
  const p = await (await w.get('/p/owner/open')).text();
  assert.match(p, /og:image" content="https:\/\/pry\.test\/pry-share\.png"|og:image" content="https:\/\/pry\.test\/p\/owner\/open\/card\.png"/);
});
