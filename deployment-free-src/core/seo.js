// What search engines and AI answer engines read: robots.txt, sitemap.xml, llms.txt, and a plain, fast HTML page for every
// PUBLIC project (/p/owner/name) and for every person who has one (/u/name). The web app itself is one page that draws
// everything with JavaScript, which crawlers handle badly; these pages carry the same public facts as real HTML, with the
// structured data (schema.org) that answer engines quote.
//
// Only what an anonymous visitor may already read is ever used: every lookup is made as nobody, so a private project,
// a missing one and a trashed one all look the same (404). Nothing here writes anything.
import { open, defaultTip, history } from './api/browse.js';
import { readEntry } from './ops.js';
import { loadMeta } from './api/sync.js';
import { publicPerson, hasProfile, activity } from './api/people.js';
import { themeOf, themeDecls, SURFACE_KEYS } from '../../web-src/src/themes.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`; // data block, never code
const one = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const CACHE = 'public, max-age=300, s-maxage=900, stale-while-revalidate=86400';
const README = ['README.md', 'readme.md', 'Readme.md', 'README.markdown', 'README.txt', 'README', 'readme.txt'];
const AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'CCBot'];
export const SITE_TAGLINE = 'Version control that lives on your machine';
export const SITE_ABOUT = 'Pry keeps every version of your projects, lets you share them from a server you own, and gives you pull requests, issues, forks, folders and a web editor. Free to run on your own computer, and free to host on Netlify or Vercel within their free limits.';

const num = (n) => Number(n).toLocaleString('en-US');
const text = (body, type, extra = {}) => new Response(body, { status: 200, headers: { 'content-type': type, 'cache-control': CACHE, ...extra } });

// ---- who is public ----
async function publicRepos(c, limit = 200) {
  const out = [];
  for (const addr of await c.flat.names()) {
    if (out.length >= limit) break;
    if (!addr.includes('/')) continue;
    const t = await targetOf(c, addr);
    if (t) out.push({ addr, t });
  }
  return out;
}

// The project at this address as an anonymous visitor sees it, or null.
async function targetOf(c, addr) {
  const id = await c.flat.idOf(addr);
  const path = id ? await c.nodes.pathOfId(id) : null;
  if (!path) return null;
  try { const t = await c.nodes.resolve(null, path); return t.node.kind === 'repo' ? t : null; } catch { return null; }
}

// ---- a tiny, safe markdown to HTML (everything is escaped first; links must be https or http) ----
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="nofollow ugc noopener">$1</a>');
}
export function markdown(src) {
  const out = [];
  let para = [], list = null, fence = null;
  const flush = () => { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } };
  const endList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(src).split(/\r?\n/)) {
    if (fence !== null) { if (line.trim().startsWith('```')) { out.push('<pre><code>' + esc(fence) + '</code></pre>'); fence = null; } else fence += (fence ? '\n' : '') + line; continue; }
    if (line.trim().startsWith('```')) { flush(); endList(); fence = ''; continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { flush(); endList(); const n = Math.min(h[1].length + 1, 5); out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
    const li = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) { flush(); const kind = /\d/.test(li[1]) ? 'ol' : 'ul'; if (list !== kind) { endList(); out.push(`<${kind}>`); list = kind; } out.push('<li>' + inline(li[2]) + '</li>'); continue; }
    if (!line.trim()) { flush(); endList(); continue; }
    if (/^\s*<[^>]*>\s*$/.test(line) || /^\s*!\[/.test(line)) continue; // html tags and images carry no text
    endList(); para.push(line.trim());
  }
  if (fence !== null) out.push('<pre><code>' + esc(fence) + '</code></pre>');
  flush(); endList();
  return out.join('\n');
}
const plain = (md) => String(md).replace(/```[\s\S]*?```/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, ' ').replace(/^#+\s*/gm, '').replace(/[*_`>#-]/g, ' ');

// ---- the page frame ----
const CSS = `@font-face{font-family:Fraunces;font-weight:500;font-display:swap;src:url(/fonts/fraunces-latin-500-normal.woff2) format("woff2")}
@font-face{font-family:"Hanken Grotesk";font-weight:400;font-display:swap;src:url(/fonts/hanken-grotesk-latin-400-normal.woff2) format("woff2")}
@font-face{font-family:"Hanken Grotesk";font-weight:600;font-display:swap;src:url(/fonts/hanken-grotesk-latin-600-normal.woff2) format("woff2")}
@font-face{font-family:"JetBrains Mono";font-weight:400;font-display:swap;src:url(/fonts/jetbrains-mono-latin-400-normal.woff2) format("woff2")}
:root{color-scheme:light dark;--bg:#faf9f6;--fg:#1c2420;--mut:#5d6a63;--pine:#17513f;--line:#e3e0d8;--card:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#121714;--fg:#e9ece8;--mut:#9aa7a0;--pine:#6fc4a4;--line:#27302b;--card:#18201c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 "Hanken Grotesk",system-ui,-apple-system,Segoe UI,sans-serif}
a{color:var(--pine)}header,main,footer{max-width:820px;margin:0 auto;padding:0 20px}header{display:flex;align-items:center;gap:14px;padding-top:22px;padding-bottom:10px}
header a.brand{font:500 22px Fraunces,Georgia,serif;color:var(--fg);text-decoration:none}header .sp{flex:1}.btn{display:inline-block;background:var(--pine);color:var(--bg);padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px}
h1{font:500 34px/1.2 Fraunces,Georgia,serif;margin:24px 0 6px;overflow-wrap:anywhere}h2{margin:32px 0 8px;font-size:20px}.mut{color:var(--mut)}.chip{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 10px;margin:0 6px 6px 0;font-size:13px;color:var(--mut)}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font-size:14px}code{font-family:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;font-size:.92em}
ul.files,ul.moments{list-style:none;padding:0;border:1px solid var(--line);border-radius:10px;background:var(--card)}ul.files li,ul.moments li{padding:8px 14px;border-top:1px solid var(--line)}ul.files li:first-child,ul.moments li:first-child{border-top:0}
footer{padding-top:30px;padding-bottom:40px;color:var(--mut);font-size:14px}.readme{border:1px solid var(--line);border-radius:10px;background:var(--card);padding:4px 20px 12px}`;

// The page wears the colours its owner chose, so a link opened by anyone looks the way the owner set it up.
const lookCss = (look) => { const t = themeOf(look?.theme); return `:root{${themeDecls(t.key)};--bg:${t.bg};--fg:${t.text};--mut:${t.muted};--pine:${t.accent};--line:${t.border};--card:${t.surface}}`; };

// The app's own index.html is bundled into the function at build time (build.mjs defines __PRY_SHELL__). Tests pass one as config.shell.
const shellOf = (c) => c.shell || (typeof __PRY_SHELL__ === 'string' ? __PRY_SHELL__ : null);

function page(c, { title, description, canonical, type = 'website', body, jsonld = [], noindex = false, image = c.origin + '/pry-share.png', imageAlt = '', look = null }) {
  const site = esc(c.siteName);
  const robots = noindex ? 'noindex, nofollow' : 'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1';
  const wide = image.endsWith('card.png') || image.endsWith('/pry-share.png');
  const imageMeta = [
    wide && '<meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">',
    imageAlt && `<meta property="og:image:alt" content="${esc(imageAlt)}"><meta name="twitter:image:alt" content="${esc(imageAlt)}">`,
    `<meta name="twitter:card" content="${wide ? 'summary_large_image' : 'summary'}">`,
  ].filter(Boolean).join('\n');
  const shell = shellOf(c);
  if (shell) {
    // Real visitors get the app itself, already dressed in the owner's colours; link previews and search engines read the tags
    // below and the text inside <noscript>. Nothing in between: no "open the app" page.
    const t = themeOf(look?.theme), surface = SURFACE_KEYS.includes(look?.surface) ? look.surface : 'flat';
    const tags = `<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${robots}">
<link rel="canonical" href="${esc(canonical)}">
<meta name="theme-color" content="${t.bg}">
<meta property="og:site_name" content="${site}">
<meta property="og:type" content="${type}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(image)}">
${imageMeta}
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
${jsonld.map(ld).join('\n')}
<style id="owner-look">:root{${themeDecls(t.key)}}</style>
`;
    return shell
      .replace(/<title>[\s\S]*?<\/title>\n?/, '')
      .replace(/<meta (?:name|property)="(?:description|robots|theme-color|application-name|apple-mobile-web-app-title|og:[^"]*|twitter:[^"]*)"[^>]*>\n?/g, '')
      .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\n?/g, '')
      .replace('<html lang="en">', () => `<html lang="en" data-mode="${t.mode}" data-theme="${t.key}" data-surface="${surface}">`)
      .replace('</head>', () => tags + '</head>')
      .replace(/<noscript>[\s\S]*?<\/noscript>/, () => `<noscript><main>${body}</main></noscript>`);
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${robots}">
<link rel="canonical" href="${esc(canonical)}">
<link rel="icon" type="image/png" href="/favicon.png">
<meta name="theme-color" content="${themeOf(look?.theme).bg}">
<meta property="og:site_name" content="${site}">
<meta property="og:type" content="${type}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(image)}">
${imageMeta}
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
${jsonld.map(ld).join('\n')}
<style>${CSS}${lookCss(look)}</style>
</head>
<body>
<header><a class="brand" href="/">${site}</a><span class="sp"></span><a class="btn" href="/#/">Open the app</a></header>
<main>
${body}
</main>
<footer><p>${esc(SITE_TAGLINE)}. <a href="/llms.txt">About this site for AI</a> · <a href="/sitemap.xml">Sitemap</a></p></footer>
</body>
</html>`;
}
const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': status === 200 ? CACHE : 'public, max-age=60', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'x-frame-options': 'DENY' } });
const notFoundPage = (c) => html(page(c, { title: 'Not found', description: 'This page does not exist or is not public.', canonical: c.origin + '/', noindex: true, body: '<h1>Not found</h1><p class="mut">This page does not exist, or it is not public.</p><p><a href="/">Back to the home page</a></p>' }), 404);

// ---- pages ----
async function projectPage(c, addr) {
  const t = await targetOf(c, addr);
  if (!t) return notFoundPage(c);
  const [owner, name] = [t.node.owner, t.node.name];
  const full = `${owner}/${name}`;
  const canonical = `${c.origin}/p/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const view = { kv: c.kv, objects: c.objects, target: t };
  const meta = (await loadMeta(view)).doc;
  let r, tip = null, files = [], readme = '', moments = [], modified = 0;
  try {
    r = await open(view);
    tip = defaultTip(r);
    if (tip) {
      const cm = await r.commit(tip);
      modified = cm.time;
      const root = await r.tree(cm.tree);
      files = [...root.d.map((d) => ({ n: d.n, dir: true })), ...root.f.map((f) => ({ n: f.n, dir: false }))].sort((a, b) => (a.dir === b.dir ? (a.n.toLowerCase() < b.n.toLowerCase() ? -1 : 1) : a.dir ? -1 : 1)).slice(0, 40);
      const want = typeof meta.readme === 'string' && meta.readme && !meta.readme.includes('/') ? [meta.readme, ...README] : README;
      const f = want.map((n) => root.f.find((x) => x.n === n)).find(Boolean);
      if (f && f.s <= 200_000) readme = (await readEntry(r, f)).toString('utf8').slice(0, 30_000);
      moments = (await history(r, tip, 8)).map(({ h, c: m }) => ({ id: h, msg: one(m.msg.split('\n', 1)[0], 140), time: m.time, author: m.author }));
    }
  } catch { /* an unreadable project still gets its page, without the parts that failed */ }
  const desc = one(meta.description || plain(readme) || `${full} on ${c.siteName}: a project kept with Pry.`, 158);
  const title = `${full}${meta.description ? ': ' + one(meta.description, 60) : ''} | ${c.siteName}`;
  const topics = Array.isArray(meta.topics) ? meta.topics.slice(0, 12) : [];
  const jsonld = [
    {
      '@context': 'https://schema.org', '@type': 'SoftwareSourceCode', name: full, description: desc, url: canonical, codeRepository: canonical,
      author: { '@type': 'Person', name: owner, url: `${c.origin}/u/${encodeURIComponent(owner)}` },
      ...(modified ? { dateModified: new Date(modified * 1000).toISOString() } : {}), ...(topics.length ? { keywords: topics.join(', ') } : {}), ...(meta.license ? { license: meta.license } : {}),
      isAccessibleForFree: true,
    },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: c.siteName, item: c.origin + '/' },
      { '@type': 'ListItem', position: 2, name: owner, item: `${c.origin}/u/${encodeURIComponent(owner)}` },
      { '@type': 'ListItem', position: 3, name: name, item: canonical }] },
  ];
  const date = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  const body = `<nav class="mut"><a href="/u/${esc(encodeURIComponent(owner))}">${esc(owner)}</a> /</nav>
<h1>${esc(name)}</h1>
<p>${esc(meta.description || desc)}</p>
<p>${topics.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}${meta.license ? `<span class="chip">${esc(meta.license)}</span>` : ''}${modified ? `<span class="chip">updated ${esc(date(modified))}</span>` : ''}</p>
<p><a class="btn" href="/#/p/${esc(owner)}/${esc(name)}">Browse, fork and discuss in the app</a></p>
<h2>Get it</h2>
<pre><code>pry connect ${esc(c.origin)}
pry clone ${esc(c.origin)}/r/${esc(owner)}/${esc(name)}</code></pre>
${files.length ? `<h2>Files</h2><ul class="files">${files.map((f) => `<li>${f.dir ? '📁' : '📄'} ${esc(f.n)}${f.dir ? '/' : ''}</li>`).join('')}</ul>` : ''}
${readme ? `<h2>About this project</h2><div class="readme">${markdown(readme)}</div>` : ''}
${moments.length ? `<h2>Recent changes</h2><ul class="moments">${moments.map((m) => `<li>${esc(m.msg)} <span class="mut">· ${esc(m.author)} · ${esc(date(m.time))}</span></li>`).join('')}</ul>` : ''}`;
  const look = (await publicPerson(c, owner))?.profile;
  return html(page(c, { title, description: desc, canonical, type: 'article', body, jsonld, image: canonical + '/card.png', imageAlt: `${full} on pry`, look }));
}

// What a person's page and share card are built from, or null when they have nothing public to show.
async function personFacts(c, who) {
  const person = await publicPerson(c, who); // only people whose account is public have a page
  if (!person) return null;
  const owner = person.name, p = person.profile;
  const mine = (await publicRepos(c)).filter(({ t }) => String(t.node.owner).toLowerCase() === owner.toLowerCase());
  if (!mine.length && !hasProfile(p)) return null;
  let act = null;
  try { act = await activity({ ...c, params: { user: owner }, principal: null }); } catch { /* the page is still worth having without the numbers */ }
  return { owner, p, mine, act };
}

// The share image: drawn on first request, then kept by the host's cache. If drawing fails the plain glyph stands in.
async function cardResponse(c, spec) {
  try {
    const [{ default: assets }, { renderCard }] = await Promise.all([import('./card-assets.js'), import('./card.js')]);
    return new Response(await renderCard(spec, assets), { status: 200, headers: { 'content-type': 'image/png', 'cache-control': CACHE } });
  } catch { return new Response(null, { status: 302, headers: { location: '/pry-share.png', 'cache-control': 'public, max-age=60' } }); }
}
const plainNotFound = () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=60' } });

async function personCard(c, who) {
  const f = await personFacts(c, who);
  if (!f) return plainNotFound();
  const { owner, p, mine, act } = f;
  const facts = [act?.total ? `${num(act.total)} moments` : '', mine.length ? `${mine.length} public project${mine.length === 1 ? '' : 's'}` : ''].filter(Boolean);
  return cardResponse(c, { theme: p.theme, surface: p.surface, title: p.display || owner, handle: '@' + owner, text: p.bio || (p.location ? `Based in ${p.location}.` : ''), chips: p.stack, facts });
}

async function projectCard(c, addr) {
  const t = await targetOf(c, addr);
  if (!t) return plainNotFound();
  const meta = (await loadMeta({ kv: c.kv, target: t })).doc;
  const look = (await publicPerson(c, t.node.owner))?.profile;
  return cardResponse(c, { theme: look?.theme, surface: look?.surface, title: t.node.name, handle: '@' + t.node.owner, text: one(meta.description, 150), chips: Array.isArray(meta.topics) ? meta.topics : [], facts: meta.license ? [String(meta.license)] : [] });
}

async function personPage(c, who) {
  const f = await personFacts(c, who);
  if (!f) return notFoundPage(c);
  const { owner, p, mine, act } = f;
  const canonical = `${c.origin}/u/${encodeURIComponent(owner)}`;
  const shown = p.display || owner;
  const items = [];
  for (const { addr, t } of mine) items.push({ addr, d: one((await loadMeta({ kv: c.kv, target: t })).doc.description, 140) });
  const site = /^https?:\/\//i.test(p.website) ? p.website : '';
  const facts = act && act.total ? `${act.total} moments saved${act.year ? `, ${act.year} in the last year` : ''}` : '';
  const desc = one([p.bio, items.length ? `${items.length} public project${items.length === 1 ? '' : 's'} (${items.slice(0, 3).map((i) => i.addr.split('/')[1]).join(', ')})` : '', facts, p.stack.length ? 'Works with ' + p.stack.slice(0, 6).join(', ') : ''].filter(Boolean).join('. ') || `${shown} on ${c.siteName}.`, 158);
  const jsonld = [{ '@context': 'https://schema.org', '@type': 'ProfilePage', url: canonical, dateModified: act?.recent?.[0] ? new Date(act.recent[0].time * 1000).toISOString() : undefined,
    mainEntity: { '@type': 'Person', name: shown, alternateName: owner, url: canonical, ...(p.bio ? { description: p.bio } : {}), ...(site ? { sameAs: [site] } : {}),
      ...(p.location ? { homeLocation: { '@type': 'Place', name: p.location } } : {}), ...(p.stack.length ? { knowsAbout: p.stack } : {}) },
    hasPart: items.map((i) => ({ '@type': 'SoftwareSourceCode', name: i.addr, url: `${c.origin}/p/${i.addr.split('/').map(encodeURIComponent).join('/')}` })) }];
  const link = (addr) => `/p/${addr.split('/').map((x) => esc(encodeURIComponent(x))).join('/')}`;
  const stats = act && act.total ? `<h2>Activity</h2>
<p>${esc(num(act.total))} moments saved across public projects${act.year ? `, ${esc(num(act.year))} in the last year, on ${esc(num(act.activeDays))} days` : ''}. Longest streak ${esc(num(act.longest))} day${act.longest === 1 ? '' : 's'}${act.current ? `, current streak ${esc(num(act.current))}` : ''}.${act.work.prs || act.work.issues ? ` ${esc(num(act.work.prs))} pull request${act.work.prs === 1 ? '' : 's'} opened (${esc(num(act.work.merged))} merged) and ${esc(num(act.work.issues))} issue${act.work.issues === 1 ? '' : 's'}.` : ''}</p>
${act.langs.length ? `<p>${act.langs.map((l) => `<span class="chip">${esc(l.name)} ${esc(l.pct)}%</span>`).join('')}</p>` : ''}
${act.recent.length ? `<ul class="moments">${act.recent.slice(0, 8).map((m) => `<li>${esc(one(m.msg, 120))} <span class="mut">· <a href="${link(m.repo)}">${esc(m.repo.split('/')[1])}</a> · ${esc(new Date(m.time * 1000).toISOString().slice(0, 10))}</span></li>`).join('')}</ul>` : ''}` : '';
  const body = `<h1>${esc(shown)}</h1><p class="mut">@${esc(owner)}${p.location ? ` · ${esc(p.location)}` : ''}${site ? ` · <a href="${esc(site)}" rel="me nofollow ugc noopener">${esc(site.replace(/^https?:\/\//i, '').replace(/\/$/, ''))}</a>` : ''}</p>
${p.bio ? `<p>${esc(p.bio)}</p>` : ''}
${p.stack.length ? `<p>${p.stack.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</p>` : ''}
${p.setup.length ? `<h2>Setup</h2><ul class="files">${p.setup.map((x) => `<li><b>${esc(x.label)}</b> <span class="mut">${esc(x.value)}</span></li>`).join('')}</ul>` : ''}
${stats}
${items.length ? `<h2>Public projects</h2><ul class="files">${items.map((i) => `<li><a href="${link(i.addr)}">${esc(i.addr.split('/')[1])}</a>${i.d ? ` <span class="mut">${esc(i.d)}</span>` : ''}</li>`).join('')}</ul>` : ''}`;
  // the title is the handle with "pry" beside it; the description is the person's own about text
  return html(page(c, { title: `@${owner} · pry`, description: one(p.bio, 158) || desc, canonical, body, jsonld, type: 'profile', image: canonical + '/card.png', imageAlt: `${shown} (@${owner}) on pry`, look: p }));
}

async function sitemap(c) {
  const repos = await publicRepos(c);
  const owners = new Map();
  const urls = [`<url><loc>${c.origin}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>`];
  for (const { addr, t } of repos) {
    const [o, n] = addr.split('/');
    owners.set(String(t.node.owner).toLowerCase(), t.node.owner);
    const when = (await loadMeta({ kv: c.kv, target: t })).doc.updated;
    urls.push(`<url><loc>${esc(`${c.origin}/p/${encodeURIComponent(o)}/${encodeURIComponent(n)}`)}</loc>${when ? `<lastmod>${new Date(when * 1000).toISOString().slice(0, 10)}</lastmod>` : ''}<changefreq>weekly</changefreq><priority>0.7</priority></url>`);
  }
  for (const o of owners.values()) urls.push(`<url><loc>${esc(`${c.origin}/u/${encodeURIComponent(o)}`)}</loc><changefreq>weekly</changefreq><priority>0.5</priority></url>`);
  return text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`, 'application/xml; charset=utf-8');
}

function robots(c) {
  const ai = AI_BOTS.map((b) => `User-agent: ${b}\nAllow: /\nDisallow: /api/\n`).join('\n');
  return text(`# Public projects and the pages about them are open to everyone, search engines and AI assistants included.\nUser-agent: *\nAllow: /\nDisallow: /api/\n\n${ai}\nSitemap: ${c.origin}/sitemap.xml\n`, 'text/plain; charset=utf-8');
}

async function llms(c) {
  const repos = await publicRepos(c, 100);
  const lines = [`# ${c.siteName}`, '', `> ${SITE_TAGLINE}. ${SITE_ABOUT}`, '',
    'Pry is a version control tool with a web app. A save is called a moment, a branch is a lane. Anyone can create an account on this site, push projects from the `pry` command line, browse and clone public projects, fork them, open pull requests and issues, and edit in the browser. Projects can be private, public, or shared with chosen people or folders.', '',
    '## How to use it', '',
    `- Connect and send everything: \`pry connect ${c.origin} --signup yourname\` then \`pry push\``,
    `- Get a public project: \`pry clone ${c.origin}/r/owner/name\``,
    '- Bring changes made on the web into your folder: `pry pull --deploy`',
    '- Local only (never the site): `pry save`, or `pry push --local`', '',
    '## Public pages', '', `- [Home](${c.origin}/): the web app`, `- [Sitemap](${c.origin}/sitemap.xml)`, ''];
  if (repos.length) {
    lines.push('## Public projects', '');
    for (const { addr, t } of repos) {
      const d = one((await loadMeta({ kv: c.kv, target: t })).doc.description, 160);
      lines.push(`- [${addr}](${c.origin}/p/${addr.split('/').map(encodeURIComponent).join('/')})${d ? ': ' + d : ''}`);
    }
    lines.push('');
  }
  return text(lines.join('\n'), 'text/plain; charset=utf-8');
}

// Returns a Response for the SEO paths, or null for anything else (the host then serves the app). GET and HEAD only.
export async function seoRoute(c) {
  const p = c.url.pathname;
  if (p === '/') return html(page(c, { title: `${c.siteName}: ${SITE_TAGLINE}`, description: one(SITE_ABOUT, 158), canonical: c.origin + '/', imageAlt: `${c.siteName}: ${SITE_TAGLINE}`, body: `<h1>${esc(c.siteName)}</h1><p>${esc(SITE_TAGLINE)}.</p><p>${esc(SITE_ABOUT)}</p>` }));
  if (p === '/robots.txt') return robots(c);
  if (p === '/sitemap.xml') return sitemap(c);
  if (p === '/llms.txt') return llms(c);
  let m = /^\/p\/([^/]+)\/([^/]+)\/card\.png$/.exec(p);
  if (m) { try { return await projectCard(c, `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`); } catch (e) { if (e instanceof URIError) return plainNotFound(); throw e; } }
  m = /^\/u\/([^/]+)\/card\.png$/.exec(p);
  if (m) { try { return await personCard(c, decodeURIComponent(m[1])); } catch (e) { if (e instanceof URIError) return plainNotFound(); throw e; } }
  m = /^\/p\/([^/]+)\/([^/]+)\/?$/.exec(p);
  if (m) { try { return await projectPage(c, `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`); } catch (e) { if (e instanceof URIError) return notFoundPage(c); throw e; } }
  m = /^\/u\/([^/]+)\/?$/.exec(p);
  if (m) { try { return await personPage(c, decodeURIComponent(m[1])); } catch (e) { if (e instanceof URIError) return notFoundPage(c); throw e; } }
  return null;
}
