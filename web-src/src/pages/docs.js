import { marked } from 'marked';
import DOMPurify from 'dompurify';
import readme from '../../../README.md';
import commands from '../../../Commands.md';
import deployment from '../../../Deployment.md';
import { h, icon, copy } from '../ui.js';
import { S, parseHash } from '../api.js';
import { brand } from '../brand.js';
import { seo } from '../seo.js';

// ---------------------------------------------------------------------------------------------------------------------
// The docs are the three guides in the repository (README, Commands, Deployment), cut into pages at build time, plus one
// page written for this screen: "Create your pry". Nothing is fetched at run time and nothing can drift from the files.
// ---------------------------------------------------------------------------------------------------------------------

const CREATE = `# Create your pry

Your pry is yours: every version of your work on your own computer, a web page that shows it, and, when you want to share,
a server you own that costs nothing to run. These five steps take you from nothing to a live address.

## 1. Install pry

**Windows:** run \`pry-setup.exe\`. It asks where to install, then adds pry to your PATH. Building the installer yourself is two commands: \`powershell -ExecutionPolicy Bypass -File scripts\\build.ps1\`, then \`dist\\pry-setup.exe\`.

**Linux and macOS:** copy the binary for your system (\`pry-linux-amd64\`, \`pry-darwin-arm64\` and so on) onto your PATH and rename it \`pry\`.

Open a **new** terminal and check it:

\`\`\`
pry --version
\`\`\`

## 2. Save your first moment

A moment is a saved snapshot of a folder. Go into any project folder and run:

\`\`\`
cd my-project
pry init
pry save -m "first moment"
\`\`\`

Do this again whenever you finish something. \`pry status\` shows what changed, and \`pry undo\` takes back the last save.

## 3. See it on the web

\`\`\`
pry server
\`\`\`

This opens \`http://localhost:7777\` with every project you have saved: files, history, lanes and an editor in the browser. Press Ctrl+C in the terminal to stop it.

## 4. Put it online for free

You need a free [Netlify](https://app.netlify.com/signup) account and the \`deployment-free\` folder from the Pry download. Nothing to build, no GitHub.

1. Make the site's admin token. On Windows (PowerShell):
   \`$b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "pry_" + ([BitConverter]::ToString($b) -replace '-','').ToLower()\`
   On macOS and Linux: \`echo "pry_$(openssl rand -hex 20)"\`
2. In Netlify choose **Add new site, Deploy manually** and drag the \`deployment-free\` folder onto the page.
3. Open **Site configuration, Environment variables** and add \`PRY_ADMIN_TOKEN\` with the token from step 1.
4. Drag the same folder onto the **Deploys** page once more, so the site reads its token.
5. Connect your computer and send everything:

\`\`\`
pry connect https://YOUR-SITE.netlify.app --signup yourname
pry push
\`\`\`

Pry prints one long **access token** when you connect. That is your password on the site: keep it in a password manager, because it is shown only once. The admin token from step 1 goes nowhere except the Netlify setting. The full walkthrough, with the other hosts and what to do when something goes wrong, is in [Deployment](Deployment.md#netlify-deployment-with-drag-and-drop-easiest-path).

## 5. Make it yours

Open your address, choose **Sign in** and paste your access token. Then:

- **Profile.** Open your profile from the dock and choose **Edit profile**: your name, a line about you, where you are from, your stack and your setup. The line about you is what appears when someone shares your link.
- **Appearance.** Choose the palette icon in the dock to pick a theme (Catppuccin, Nord, Dracula, Monokai, Tokyo Night, Gruvbox and more) and a surface (flat, glass, soft or hard). Everyone who visits your pages sees the look you pick.
- **Share.** Your page is \`https://YOUR-SITE/u/yourname\`. Its link preview shows \`@yourname\` with a short card about you, drawn in your theme.
- **Make it public.** New accounts are private. On your profile, choose **Make account public** to let anyone see your page and the projects you mark public.
`;

// ---- cutting the markdown into pages ----

const slugify = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');
const plain = (t) => t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_]/g, '').trim();

// "`pry save -m "x"` ..." becomes "pry save"; any other heading is just cleaned of markdown.
function shortTitle(raw) {
  if (/^(`[^`]+`)(\s*·\s*`[^`]+`)*$/.test(raw.trim())) { const m = /^`(pry(?: [a-z][\w-]*)?)/.exec(raw.trim()); if (m) return m[1]; }
  return plain(raw);
}

// [{level, text, lines}] for each heading of level 2 or 3; lines before the first heading are level 0.
function cut(md) {
  const parts = [{ level: 0, text: '', lines: [] }];
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = !fence && /^(#{2,3}) (.*)$/.exec(line);
    if (m) parts.push({ level: m[1].length, text: m[2], lines: [line] });
    else parts[parts.length - 1].lines.push(line);
  }
  return parts;
}

const pages = []; // {id, title, section, group, md}
const byId = new Map();
const idForSlug = new Map(); // heading slug -> page id, for links that point inside the guides
const firstOfFile = {};
const pendingSlug = new Map();

function add(group, section, title, md, file) {
  let id = (file + '-' + slugify(plain(title))).replace(/-+/g, '-'), n = 1;
  while (byId.has(id)) id = `${file}-${slugify(plain(title))}-${++n}`;
  const page = { id, title, section, group, md: md.trim() };
  pages.push(page); byId.set(id, page);
  firstOfFile[file] ??= page;
  return page;
}

function load(md, file, group, { skip = [], takeGroup = () => group, intro = null } = {}) {
  const parts = cut(md);
  if (intro && parts[0].lines.join('\n').trim()) add(group, null, intro, parts[0].lines.join('\n'), file);
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p.level !== 2 || skip.includes(plain(p.text))) continue;
    const subs = [];
    while (parts[i + 1] && parts[i + 1].level === 3) subs.push(parts[++i]);
    const g = takeGroup(plain(p.text)), sec = plain(p.text);
    const body = p.lines.join('\n');
    if (!subs.length) { add(g, null, sec, body, file); continue; }
    const lead = p.lines.slice(1).join('').trim().length > 24 ? add(g, sec, 'Overview', body, file) : null;
    const made = subs.map((s) => add(g, sec, shortTitle(s.text), s.lines.join('\n'), file));
    if (!lead) pendingSlug.set(slugify(sec), made[0].id); // a link to the section itself opens its first page
  }
}

const hasLead = (md) => md.slice(md.indexOf('**Version control'));
pages.push(Object.assign({ id: 'create', title: 'Create your pry', section: null, group: 'Get started', md: CREATE }));
byId.set('create', pages[0]);
load(hasLead(readme), 'guide', 'Guide', { skip: ['Contents'], takeGroup: (t) => (['Install', 'How it works'].includes(t) ? 'Get started' : 'Guide') });
load(commands, 'commands', 'Commands', { skip: ['Contents'], intro: 'Overview' });
load(deployment, 'deploy', 'Deployment', { skip: ['Contents'], intro: 'Overview' });

// where each heading lives, so a link such as Commands.md#updating-pry or #install lands on the right page
for (const pg of pages) {
  let fence = false;
  for (const line of pg.md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = !fence && /^#{1,6} (.*)$/.exec(line);
    if (m) { const s = slugify(plain(m[1])); if (!idForSlug.has(s)) idForSlug.set(s, pg.id); }
  }
}
for (const [s, id] of pendingSlug) if (!idForSlug.has(s)) idForSlug.set(s, id);
const FILE_HOME = { 'readme.md': 'create', 'commands.md': 'commands-overview', 'deployment.md': 'deploy-overview' };
const GROUP_ORDER = ['Get started', 'Guide', 'Commands', 'Deployment'];
const bySlug = (s) => (s && idForSlug.get(s)) || null;

// ---- search: plain words, not exact phrases ----
// "How to create my own token" finds the sections about tokens. Each section (a heading and its text) is scored on its own;
// filler words are dropped, word endings are folded together, and a few families of near-synonyms count for a little.

const STOP = new Set('a about an and any are as at be been by can could did do does for from get give go has have how i if in into is it its just like me more my need needs of on one or our own please should so some that the their them then there these they this to up us use used using want was we what when where which who why will with would you your yours'.split(' '));
const FAMILIES = [
  'create make generate new add issue invite signup register build start setup',
  'token key secret password credential login signin auth',
  'delete remove erase rm trash destroy',
  'install download setup',
  'deploy host publish online netlify vercel server',
  'undo revert rollback restore',
  'branch lane',
  'commit moment save snapshot',
  'share public link',
  'fork copy clone',
  'update upgrade',
  'folder team group',
  'conflict merge clash',
  'private permission access visibility',
];
const stem = (w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w);
const words = (t) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
const family = new Map();
for (const f of FAMILIES) { const stems = f.split(' ').map(stem); for (const w of stems) family.set(w, [...(family.get(w) || []), ...stems.filter((x) => x !== w)]); }
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let index = null;
function buildIndex() {
  const rows = [];
  for (const pg of pages) {
    const seen = {}; let fence = false;
    let cur = { page: pg, head: pg.title, anchor: '', lines: [] };
    const flush = () => { if (cur.lines.length || cur.anchor === '') rows.push(cur); };
    for (const line of pg.md.split('\n')) {
      if (/^\s*```/.test(line)) fence = !fence;
      const m = !fence && /^(#{1,4}) (.*)$/.exec(line);
      if (m) {
        const base = slugify(plain(m[2])) || 'section', n = seen[base] = (seen[base] ?? -1) + 1;
        flush(); cur = { page: pg, head: plain(m[2]), anchor: n ? `${base}-${n}` : base, lines: [] };
      } else cur.lines.push(line);
    }
    flush();
  }
  const count = (t) => { const m = new Map(); for (const w of words(t)) { const k = stem(w); m.set(k, (m.get(k) || 0) + 1); } return m; };
  for (const r of rows) {
    r.text = r.lines.join(' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_|>#]/g, ' ').replace(/\s+/g, ' ').trim();
    r.tf = count(r.text); r.hf = count(r.head); r.pf = count(r.page.title);
    r.len = Math.sqrt(1 + r.text.length / 400);
  }
  const df = new Map();
  for (const r of rows) for (const k of new Set([...r.tf.keys(), ...r.hf.keys(), ...r.pf.keys()])) df.set(k, (df.get(k) || 0) + 1);
  return { rows, idf: (k) => Math.log(1 + rows.length / (1 + (df.get(k) || 0))) };
}

function findDocs(q) {
  index ??= buildIndex();
  const core = [...new Set(words(q).filter((w) => !STOP.has(w)).map(stem))];
  if (!core.length) return [];
  const extra = [...new Set(core.flatMap((k) => family.get(k) || []))].filter((k) => !core.includes(k));
  const scored = [];
  for (const r of index.rows) {
    let score = 0, hit = 0;
    for (const [terms, w] of [[core, 1], [extra, 0.35]]) for (const k of terms) {
      const tf = r.tf.get(k) || 0, hf = r.hf.get(k) || 0, pf = r.pf.get(k) || 0;
      if (!tf && !hf && !pf) continue;
      if (w === 1) hit++;
      score += w * index.idf(k) * ((tf ? 1 + Math.log(tf) : 0) / r.len + (hf ? 3 : 0) + (pf ? 1.5 : 0));
    }
    if (!score) continue;
    const cover = hit / core.length;
    score *= 0.35 + cover * (cover === 1 ? 1.8 : 1);
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const perPage = new Map(), out = [];
  for (const s of scored) {
    if ((perPage.get(s.r.page.id) || 0) >= 2) continue;
    perPage.set(s.r.page.id, (perPage.get(s.r.page.id) || 0) + 1);
    out.push({ ...s, terms: [...core, ...extra] });
    if (out.length >= 12) break;
  }
  return out;
}

// a short stretch of the section around the best match, with the matching words marked
function snippet(r, terms) {
  const text = r.text, lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) { const m = new RegExp('\\b' + esc(t), 'i').exec(lower); if (m && (at < 0 || m.index < at)) at = m.index; }
  const from = Math.max(0, at < 0 ? 0 : at - 50), part = text.slice(from, from + 170);
  const out = [from > 0 ? '… ' : ''];
  const re = new RegExp('\\b(' + terms.map(esc).join('|') + ')\\w*', 'gi');
  let last = 0, m;
  while ((m = re.exec(part))) { out.push(part.slice(last, m.index), h('mark', {}, m[0])); last = m.index + m[0].length; }
  out.push(part.slice(last), from + 170 < text.length ? ' …' : '');
  return out;
}

// ---- rendering ----

function render(page) {
  const raw = marked.parse(page.md, { gfm: true, async: false });
  const box = h('div', { class: 'md docs-md' });
  box.innerHTML = DOMPurify.sanitize(raw, { FORBID_ATTR: ['style'], FORBID_TAGS: ['style', 'form', 'input', 'img'] });
  const seen = {};
  box.querySelectorAll('h1,h2,h3,h4').forEach((hd) => {
    const base = slugify(hd.textContent) || 'section';
    const n = seen[base] = (seen[base] ?? -1) + 1;
    hd.id = n ? `${base}-${n}` : base;
  });
  // the page title is drawn above the text; a command's full signature stays as its first line
  const lead = box.firstElementChild;
  if (lead && /^H[1-3]$/.test(lead.tagName)) { if (lead.tagName === 'H3' && plain(lead.textContent) !== page.title) lead.className = 'sig'; else lead.remove(); }
  box.querySelectorAll('a[href]').forEach((a) => {
    const u = a.getAttribute('href');
    if (/^(https?:|mailto:)/i.test(u)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; return; }
    const [file, frag] = u.split('#');
    let id = null;
    if (!file) id = bySlug(frag) ?? (box.querySelector('#' + CSS.escape(frag || '')) ? page.id : null);
    else id = (frag && bySlug(frag)) || FILE_HOME[file.toLowerCase()] || null;
    if (id) { a.setAttribute('href', `#/docs/${id}${frag ? '/' + encodeURIComponent(frag) : ''}`); }
    else a.replaceWith(...a.childNodes); // a link to something that is not in the docs becomes plain text
  });
  box.querySelectorAll('pre').forEach((pre) => {
    const code = pre.querySelector('code');
    const text = (code || pre).textContent.replace(/\n$/, '');
    const lang = ((code?.className.match(/language-([\w+-]+)/) || [])[1] || '').toLowerCase();
    const head = h('div', { class: 'cb-head' }, h('span', {}, lang || 'terminal'), h('button', { class: 'cb-copy', type: 'button', title: 'Copy', onclick: () => copy(text, 'Copied') }, icon('copy'), 'Copy'));
    const wrap = h('div', { class: 'codeblock' }, head);
    pre.replaceWith(wrap); wrap.append(pre);
  });
  box.querySelectorAll('table').forEach((t) => { const w = h('div', { class: 'table-wrap' }); t.replaceWith(w); w.append(t); });
  return box;
}

// ---- the page ----

let watcher = null, navScroll = 0;

export async function docsPage(view, segs = []) {
  brand({ css: S.org.customCss });
  watcher?.disconnect();
  const page = byId.get(segs[0]) || pages[0];
  const at = pages.indexOf(page);
  seo({ title: `${page.title} · Docs · ${S.org.name || 'Pry'}`, description: 'How to install, use and deploy pry: every command, every host.' });

  const body = render(page);
  const heads = [...body.querySelectorAll('h2,h3')].filter((x) => !x.classList.contains('sig'));
  const toc = h('nav', { class: 'docs-toc', 'aria-label': 'On this page' }, heads.length ? h('div', { class: 'toc-h' }, 'On this page') : null,
    heads.map((hd) => h('a', { class: 'toc-i l' + hd.tagName[1], href: `#/docs/${page.id}/${encodeURIComponent(hd.id)}`, 'data-id': hd.id, onclick: (e) => { e.preventDefault(); hd.scrollIntoView({ behavior: 'smooth', block: 'start' }); history.replaceState(null, '', `#/docs/${page.id}/${encodeURIComponent(hd.id)}`); } }, hd.textContent)));

  // ---- the navigation ----
  const search = h('input', { class: 'input docs-search', type: 'search', placeholder: 'Search the docs', 'aria-label': 'Search the docs' });
  const nav = h('nav', { class: 'docs-nav', 'aria-label': 'Docs' });
  const link = (p, label) => h('a', { class: 'dn-link' + (p.id === page.id ? ' on' : '') + (p.group === 'Commands' && /^pry/.test(p.title) ? ' cmd' : ''), href: `#/docs/${p.id}`, 'aria-current': p.id === page.id ? 'page' : null }, label ?? p.title);
  const results = h('div', { class: 'docs-results', hidden: true, role: 'listbox' });
  const showResults = () => {
    const q = search.value.trim();
    if (q.length < 2) { results.hidden = true; return; }
    const hits = findDocs(q);
    results.hidden = false;
    results.replaceChildren(...(hits.length
      ? hits.map((x) => h('a', { class: 'dr-hit', role: 'option', href: `#/docs/${x.r.page.id}${x.r.anchor ? '/' + encodeURIComponent(x.r.anchor) : ''}`, onclick: () => { results.hidden = true; } },
        h('span', { class: 'dr-t' }, x.r.head),
        h('span', { class: 'dr-w' }, [x.r.page.group, x.r.page.section, x.r.page.title !== x.r.head ? x.r.page.title : null].filter(Boolean).join(' / ')),
        h('span', { class: 'dr-s' }, snippet(x.r, x.terms))))
      : [h('p', { class: 'dr-none' }, 'Nothing found for “' + q + '”. Try one or two key words, such as “token” or “deploy”.')]));
  };
  const drawNav = () => {
    nav.replaceChildren(...GROUP_ORDER.map((g) => {
      const inGroup = pages.filter((p) => p.group === g);
      const sections = [...new Set(inGroup.map((p) => p.section))];
      return h('div', { class: 'dn-group' }, h('div', { class: 'dn-title' }, g),
        sections.map((s) => {
          const list = inGroup.filter((p) => p.section === s);
          if (!s) return list.map((p) => link(p));
          const open = list.some((p) => p.id === page.id);
          return h('details', { class: 'dn-sec', open }, h('summary', {}, s), list.map((p) => link(p)));
        }));
    }));
  };
  search.addEventListener('input', showResults);
  search.addEventListener('focus', showResults);
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { results.hidden = true; search.blur(); } else if (e.key === 'Enter') results.querySelector('.dr-hit')?.click(); });
  document.addEventListener('pointerdown', (e) => { if (!results.hidden && !results.contains(e.target) && e.target !== search) results.hidden = true; });
  drawNav();
  const asked = parseHash().q.get('search'); // a link can carry a search: #/docs/create?search=deploy+to+netlify
  if (asked) { search.value = asked; showResults(); }

  const prev = pages[at - 1], next = pages[at + 1];
  const step = (p, dir) => p ? h('a', { class: 'dpn ' + dir, href: `#/docs/${p.id}` }, h('span', { class: 'dpn-k' }, dir === 'prev' ? 'Previous' : 'Next'), h('span', { class: 'dpn-t' }, p.title)) : h('span');
  const menu = h('details', { class: 'docs-menu' }, h('summary', { class: 'btn' }, icon('menu'), 'Docs menu'), h('div', { class: 'docs-menu-body' }, h('div', { class: 'docs-searchbox' }, search, results), nav));

  const side = h('aside', { class: 'docs-side' }, h('div', { class: 'docs-side-in' }, menu));
  view.replaceChildren(h('div', { class: 'docs' }, side,
    h('article', { class: 'docs-main' },
      h('div', { class: 'docs-crumb' }, [page.group, page.section].filter(Boolean).join(' / ')),
      h('h1', { class: 'docs-h1' + (/^pry( |$)/.test(page.title) ? ' mono' : '') }, page.title),
      page.id === 'create' ? h('div', { class: 'docs-cta' }, h('a', { class: 'btn primary', href: '#/docs/deploy-netlify-deployment-with-drag-and-drop-easiest-path' }, icon('upload'), 'Skip to deploying'), h('a', { class: 'btn', href: '#/docs/commands-getting-started-in-five-minutes' }, icon('code'), 'The command line in five minutes')) : null,
      body,
      h('div', { class: 'dpn-row' }, step(prev, 'prev'), step(next, 'next'))),
    h('aside', { class: 'docs-right' }, toc)));
  nav.scrollTop = navScroll;
  nav.addEventListener('scroll', () => { navScroll = nav.scrollTop; }, { passive: true });
  // the menu is always open on wide screens and folded on narrow ones
  const wide = matchMedia('(min-width: 900px)');
  const fit = () => { menu.open = wide.matches; };
  fit(); wide.addEventListener('change', fit, { once: false });

  if (segs[1]) { const el = body.querySelector('#' + CSS.escape(decodeURIComponent(segs[1]))); el ? requestAnimationFrame(() => el.scrollIntoView({ block: 'start' })) : window.scrollTo(0, 0); }
  else window.scrollTo(0, 0);

  // the heading being read lights its mark on the right
  if (heads.length && 'IntersectionObserver' in window) {
    const marks = new Map([...toc.querySelectorAll('.toc-i')].map((a) => [a.dataset.id, a]));
    watcher = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { marks.forEach((a) => a.classList.remove('on')); marks.get(e.target.id)?.classList.add('on'); }
    }, { rootMargin: '-12% 0px -78% 0px' });
    heads.forEach((hd) => watcher.observe(hd));
  }
}

export const docsHome = '#/docs/create';
