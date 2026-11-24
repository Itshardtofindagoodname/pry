import './style.css';
import { h, icon, mark, menu } from './ui.js';
import { brand, applyLook, lookOf, rememberedLook, siteLook, SITE } from './brand.js';
import { S, api, prefetch, loadMe, parseHash, ApiError } from './api.js';
import { homePage } from './pages/home.js';
import { seo } from './seo.js';
import { orgPage } from './pages/org.js';
import { loginPage } from './pages/login.js';
import { profilePage } from './pages/profile.js';
import { deletedPage } from './pages/deleted.js';
import { foldersPage } from './pages/folders.js';
import { signupPage } from './pages/signup.js';
import { openAppearance } from './appearance.js';

// Small or busy devices get a lighter page: no blur, no animation, opaque panels (see "lite" in style.css).
const root = document.documentElement;
if ((navigator.deviceMemory && navigator.deviceMemory <= 2) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) || matchMedia('(prefers-reduced-data: reduce)').matches) root.setAttribute('data-lite', '');

// A shared link such as /u/ann opens the app on that person's page.
if (/^\/(u|p)\/[^/]/.test(location.pathname) && !location.hash) history.replaceState(null, '', '/#' + location.pathname + location.search);

// ---- first paint: the right colours and the first request start before anything else is ready ----
const first = parseHash().segs;
{
  const who = (first[0] === 'u' || first[0] === 'p') && first[1] ? decodeURIComponent(first[1]) : null;
  const kept = rememberedLook(who || SITE);
  if (kept) applyLook(kept);
  if (!first.length) prefetch('/repos');
  if (who && first[0] === 'u') { prefetch('/users/' + encodeURIComponent(who)); prefetch(`/users/${encodeURIComponent(who)}/activity?tz=${new Date().getTimezoneOffset()}`); }
}

// ---- chrome: a slim top strip, the page, and the dock ----
const app = document.getElementById('app');
const bar = h('header', { class: 'topbar' });
const view = h('main', { class: 'fade-in' });
let dock = null; // the dock (and GSAP behind it) is a separate download that arrives just after the first paint
app.replaceChildren(bar, view, ...[...app.querySelectorAll('.dock-wrap')]);

// "Sign in" and "Create account" share one button; with sign-up closed it is just a Sign in link
function accountEntry() {
  if (S.mode !== 'org') return null;
  if (!(S.free && S.signup)) return h('a', { class: 'btn sm', href: '#/login' }, 'Sign in');
  const b = h('button', { class: 'btn sm', 'aria-haspopup': 'menu', onclick: () => menu(b, [{ label: 'Sign in', icon: 'user', href: '#/login' }, { label: 'Create account', icon: 'plus', href: '#/signup' }], (it) => { location.hash = it.href; }) }, 'Account', icon('down'));
  return b;
}

function drawBar() {
  const org = S.org || {};
  bar.replaceChildren(h('div', { class: 'inner' },
    h('a', { class: 'brand', href: '#/' }, h('span', { class: 'logo' }, mark(org.icon)), h('span', {}, org.name || 'Pry')),
    h('span', { class: 'spacer' }),
    S.user
      ? h('a', { class: 'btn', href: '#/docs/create' }, icon('book'), 'Docs')
      : [h('a', { class: 'btn primary create', href: '#/docs/create' }, icon('spark'), h('span', { class: 'lg' }, 'Create your pry'), h('span', { class: 'sm' }, 'Create')),
        accountEntry()]));
}

function drawDock() {
  if (!dock) return;
  const { segs } = parseHash();
  const me = S.user?.name;
  const id = !segs.length || segs[0] === 'p' ? 'home' : segs[0] === 'u' ? (segs[1] === me ? 'me' : '') : ['login', 'signup'].includes(segs[0]) ? 'login' : segs[0] === 'f' ? 'folders' : segs[0];
  const canSeeDeleted = S.mode === 'local' || S.user?.role === 'owner' || (S.free && S.user);
  dock.update([
    { id: 'home', label: 'Projects', icon: 'home', href: '#/' },
    S.folders && { id: 'folders', label: 'Folders', icon: 'folder', href: '#/f' },
    canSeeDeleted && { id: 'deleted', label: 'Deleted', icon: 'trash', href: '#/deleted' },
    { id: 'docs', label: 'Docs', icon: 'book', href: '#/docs/create' },
    S.mode === 'org' && S.user?.role === 'owner' && { id: 'org', label: 'People and access', icon: 'building', href: '#/org' },
    me && { id: 'me', label: 'Your profile', icon: 'user', href: '#/u/' + encodeURIComponent(me), gap: true },
    me && { id: 'look', label: 'Appearance', icon: 'palette', onclick: () => openAppearance() },
    !me && S.mode === 'org' && { id: 'login', label: 'Sign in', icon: 'user', href: '#/login', gap: true },
  ].filter(Boolean), id);
}

// Whose pages these are decides how they look: a profile (and, on a free site, a person's projects) wears that person's
// theme for every visitor. Every other page wears the site's look, which is its owner's choice.
function subjectOf(segs) {
  if (segs[0] === 'u' && segs[1]) return segs[1];
  if (segs[0] === 'p' && S.free && segs[1]) return segs[1];
  return null;
}
const profileOf = async (name) => (await api('/users/' + encodeURIComponent(name), { quiet: true })).profile;
async function dress(segs, id) {
  const who = subjectOf(segs);
  if (!who) {
    const site = siteLook(S.org?.look);
    if (site) applyLook(site);
    else if (S.user) { const look = await lookOf(S.user.name, profileOf); if (id === current) applyLook(look); } // a local server has no site owner: your own choice
    else applyLook(null);
    return;
  }
  const kept = rememberedLook(who);
  if (kept) applyLook(kept);
  const look = await lookOf(who, profileOf);
  if (id === current) applyLook(look);
}

// What the page will look like, drawn while its data is on the way.
const bone = (w, hgt, cls = '') => h('div', { class: 'skel ' + cls, style: { width: w, height: hgt } });
function skeleton(segs) {
  if (!segs.length) return h('div', { class: 'home sk' },
    h('aside', { class: 'home-aside' }, bone('60px', '72px'), bone('70%', '14px'), bone('100%', '38px'), bone('100%', '38px')),
    h('div', { class: 'home-main' }, [0, 1, 2, 3].map(() => h('div', { class: 'sk-row' }, bone('44px', '44px', 'round'), h('div', { class: 'col', style: { gap: '9px', flex: 1 } }, bone('38%', '20px'), bone('72%', '13px'))))));
  if (segs[0] === 'docs') return h('div', { class: 'docs sk' },
    h('aside', { class: 'docs-side' }, h('div', { class: 'col', style: { gap: '10px' } }, bone('100%', '38px'), [0, 1, 2, 3, 4, 5, 6].map((i) => bone(60 + (i % 3) * 12 + '%', '14px')))),
    h('article', { class: 'docs-main' }, bone('42%', '44px'), h('div', { class: 'col', style: { gap: '12px', marginTop: '26px' } }, [0, 1, 2, 3, 4, 5].map((i) => bone(i % 3 === 2 ? '66%' : '100%', '14px')), bone('100%', '120px'))),
    h('aside', { class: 'docs-right' }));
  if (segs[0] === 'u') return h('div', { class: 'pf sk' }, bone('55%', '84px'), bone('120px', '16px'), h('div', { class: 'col', style: { gap: '10px', marginTop: '22px', maxWidth: '520px' } }, bone('100%', '16px'), bone('80%', '16px')), bone('100%', '180px', 'sk-gap'));
  return h('div', { class: 'col sk' }, bone('40%', '34px'), bone('100%', '14px'), bone('70%', '14px'), bone('100%', '160px', 'sk-gap'));
}

let current = 0;
async function route(arg) {
  const soft = arg === 'soft'; // a quiet redraw with fresher data: no skeleton, same scroll position
  const id = ++current;
  const { segs, q } = parseHash();
  seo({ title: S.org?.name || 'Pry', index: !segs.length && S.mode !== 'local' }); // the home page is the one app screen worth indexing; the rest set their own
  app.classList.toggle('wide', segs[0] === 'docs');
  if (!soft) view.replaceChildren(skeleton(segs));
  drawBar(); drawDock();
  dress(segs, id);
  try {
    let page;
    if (!segs.length) page = homePage(view);
    else if (segs[0] === 'f' && S.folders) page = foldersPage(view, segs[1] || '');
    else if (segs[0] === 'signup') page = signupPage(view, () => { drawBar(); drawDock(); });
    else if (segs[0] === 'p' && segs[1]) {
      // on a server with many people a project is owner/name: two segments
      const two = S.free && !segs[1].includes('/');
      page = import('./pages/repo.js').then((m) => m.repoPage(view, two ? segs[1] + '/' + (segs[2] || '') : segs[1], (two ? segs[3] : segs[2]) || 'files', q));
    }
    else if (segs[0] === 'u' && segs[1]) page = profilePage(view, segs[1]);
    else if (segs[0] === 'org' && S.mode === 'org') page = orgPage(view);
    else if (segs[0] === 'deleted') page = deletedPage(view);
    else if (segs[0] === 'docs') page = import('./pages/docs.js').then((m) => m.docsPage(view, segs.slice(1)));
    else if (segs[0] === 'login') page = loginPage(view, () => { drawBar(); drawDock(); });
    else page = Promise.resolve(view.replaceChildren(h('div', { class: 'empty' }, h('h3', {}, 'Page not found'), h('a', { href: '#/' }, 'Back to projects'))));
    await page;
  } catch (e) {
    if (id !== current) return;
    if (e instanceof ApiError && e.status === 401 && S.mode === 'org') { location.hash = '#/login'; return; }
    brand({});
    view.replaceChildren(h('div', { class: 'empty card pad' }, h('h3', {}, e instanceof ApiError && e.status === 404 ? 'Not found' : 'Something went wrong'), h('p', {}, e.message || String(e)), h('div', { class: 'row', style: { gap: '8px', justifyContent: 'center' } }, h('button', { class: 'btn primary', onclick: () => route() }, 'Try again'), h('a', { class: 'btn', href: '#/' }, 'Back to projects'))));
  }
}

window.addEventListener('hashchange', route);
// the person signed out (or in) somewhere inside a page: redraw the chrome
window.addEventListener('pry:me', () => { drawBar(); drawDock(); });
// A cached answer was drawn first and the server's answer differs: draw the page again, unless the person is typing or a dialog is open
window.addEventListener('pry:refresh', () => {
  if (document.querySelector('.overlay, input:focus, textarea:focus, [contenteditable]:focus, .cm-focused')) return;
  const y = scrollY;
  route('soft').then(() => scrollTo(0, y));
});

(async function boot() {
  try {
    await loadMe({ cached: true }); // last visit's answer at once, checked in the background
  } catch (e) {
    view.replaceChildren(h('div', { class: 'empty' }, h('h3', {}, 'The pry server is not answering'), h('p', {}, e.message)));
    return;
  }
  brand({ css: S.org.customCss });
  route();
  if (S.mode === 'local') liveRefresh();
  else if (S.free) setTimeout(() => api('/repos', { quiet: true }).catch(() => {}), 1500); // warm the project list for the next click
  // GSAP and the dock come a moment later, so the page is already on screen
  import('./dock.js').then(({ createDock }) => {
    dock = createDock();
    app.querySelectorAll('.dock-wrap').forEach((n) => n.remove());
    app.append(dock.el);
    drawDock();
  });
})();

// Hot reload for the local home page: `pry save` writes the hub folder directly, so poll the server's change counter
// and redraw the project list. Only the home page (nothing to lose there), never while typing or in a dialog.
function liveRefresh() {
  let rev;
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const p = await (await fetch('/api/ping')).json();
      if (rev === undefined) rev = p.rev;
      else if (p.rev !== rev && !parseHash().segs.length && !document.querySelector('.overlay, input:focus, textarea:focus')) { rev = p.rev; route(); }
    } catch { /* server stopped; the next tick tries again */ }
  }, 2000);
}
