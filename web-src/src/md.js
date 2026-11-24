import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { h } from './ui.js';
import { href } from './api.js';

function resolve(dir, rel) {
  const parts = (rel.startsWith('/') ? rel.slice(1) : (dir ? dir + '/' : '') + rel).split('/');
  const out = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}

// GitHub-style heading ids, so `[Install](#install)` and links from other files land on the right heading.
const slugify = s => s.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');

/** Scrolls to the element with this id inside root (ids are only unique per rendered document). */
export function scrollToId(root, id) {
  let want = id;
  try { want = decodeURIComponent(id); } catch { /* keep the raw text */ }
  const el = want && [...root.querySelectorAll('[id]')].find(e => e.id === want);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return !!el;
}

/** Renders sanitized markdown. Relative links/images point back into the project at the same ref. */
export function renderMarkdown(src, { repo, ref, dir = '' }) {
  const raw = marked.parse(src, { gfm: true, async: false });
  const clean = DOMPurify.sanitize(raw, { FORBID_ATTR: ['style'], FORBID_TAGS: ['style', 'form', 'input'] });
  const box = h('div', { class: 'md' });
  box.innerHTML = clean;
  const seen = {};
  box.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(hd => {
    const base = slugify(hd.textContent) || 'section';
    const n = seen[base] = (seen[base] ?? -1) + 1;
    hd.id = n ? `${base}-${n}` : base;
  });
  box.querySelectorAll('a[href]').forEach(a => {
    const u = a.getAttribute('href');
    if (/^(https?:|mailto:)/i.test(u)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    else if (u.startsWith('#')) {
      // the app routes on the URL hash, so a bare #heading would be read as a page: scroll instead of navigating
      a.addEventListener('click', e => { e.preventDefault(); scrollToId(box, u.slice(1)); });
    } else {
      const [path, frag] = u.split('#');
      a.setAttribute('href', href(`/p/${repo}/blob`, { ref, path: resolve(dir, path), frag }));
    }
  });
  box.querySelectorAll('img[src]').forEach(img => {
    const u = img.getAttribute('src');
    if (/^(https?:|data:)/i.test(u)) { img.referrerPolicy = 'no-referrer'; return; }
    img.setAttribute('src', `/api/r/${repo}/file?` + new URLSearchParams({ ref: ref || '', path: resolve(dir, u.split('?')[0]) }));
  });
  box.querySelectorAll('pre > code').forEach(code => {
    const lang = ((code.className.match(/language-([\w+-]+)/) || [])[1] || '').toLowerCase();
    const pre = code.parentElement;
    // the plain block stays until the highlighter (a separate download) is ready, so nothing jumps
    import('./editor.js').then(({ createEditor }) => {
      if (!pre.isConnected) return;
      const host = h('div');
      pre.replaceWith(host);
      createEditor({ parent: host, doc: code.textContent.replace(/\n$/, ''), filename: 'x.' + lang, readOnly: true, gutter: false, wrap: true });
    });
  });
  return box;
}
