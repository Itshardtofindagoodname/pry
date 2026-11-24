// Keeps the page's title, description and address tags in step with what is on screen, for search and answer engines that
// run JavaScript, and for link previews. A page that is public has a server-rendered twin at `path` (/p/owner/name):
// that is its canonical address. Anything private, signed-in or in a settings screen is marked noindex.
const tag = (sel, make) => document.head.querySelector(sel) || document.head.appendChild(make());
const meta = (attr, key) => tag(`meta[${attr}="${key}"]`, () => { const m = document.createElement('meta'); m.setAttribute(attr, key); return m; });

export function seo({ title, description, path = null, index = false, image = null } = {}) {
  if (title) document.title = title;
  const desc = (description || '').replace(/\s+/g, ' ').trim().slice(0, 158);
  if (desc) { meta('name', 'description').content = desc; meta('property', 'og:description').content = desc; meta('name', 'twitter:description').content = desc; }
  if (title) { meta('property', 'og:title').content = title; meta('name', 'twitter:title').content = title; }
  meta('name', 'robots').content = index ? 'index, follow, max-snippet:-1, max-image-preview:large' : 'noindex, nofollow';
  const url = location.origin + (path ?? '/');
  tag('link[rel="canonical"]', () => { const l = document.createElement('link'); l.rel = 'canonical'; return l; }).href = url;
  meta('property', 'og:url').content = url;
  const pic = location.origin + (image || '/pry-share.png'); // a person's or project's own card when it has one
  meta('property', 'og:image').content = pic;
  meta('name', 'twitter:image').content = pic;
  meta('name', 'twitter:card').content = 'summary_large_image';
}
