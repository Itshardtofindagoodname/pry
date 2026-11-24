import { themeOf, themeDecls, DEFAULT_THEME, DEFAULT_SURFACE, SURFACE_KEYS, THEME_KEYS } from './themes.js';

// What a page looks like is chosen by the person it belongs to, not by whoever is looking: a profile, and the projects
// under it, are drawn in their owner's theme and surface for every visitor. Nobody gets a toggle in the corner.
const root = document.documentElement;

// Two style tags, in this order after the stylesheet: the theme, then a project's or organization's own CSS, which wins.
const mk = (id) => { const st = document.createElement('style'); st.id = id; document.head.append(st); return st; };
const lookStyle = mk('look-vars'), brandStyle = mk('brand-css');

let current = { theme: DEFAULT_THEME, surface: DEFAULT_SURFACE };
export const getLook = () => ({ ...current });

const clean = (l) => ({ theme: THEME_KEYS.includes(l?.theme) ? l.theme : DEFAULT_THEME, surface: SURFACE_KEYS.includes(l?.surface) ? l.surface : DEFAULT_SURFACE });

/** Paints a theme and a surface onto the whole page. */
export function applyLook(look) {
  current = clean(look);
  const t = themeOf(current.theme);
  lookStyle.textContent = `:root{${themeDecls(t.key)}}`;
  root.dataset.mode = t.mode;
  root.dataset.theme = t.key;
  root.dataset.surface = current.surface;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t.bg);
}

// The last look seen for each person is kept in this browser so the page opens in the right colours before the server
// answers. The server stays the source of truth: every load asks again.
const memo = new Map();
const key = (name) => 'pry-look:' + String(name).toLowerCase();
export function rememberedLook(name) {
  try { return JSON.parse(localStorage.getItem(key(name)) || 'null'); } catch { return null; }
}
export function lookOf(name, fetchProfile) {
  const k = String(name).toLowerCase();
  if (!memo.has(k)) memo.set(k, fetchProfile(name).then(p => clean(p), () => { memo.delete(k); return clean(null); })); // a failed lookup is asked again next time
  return memo.get(k).then(l => { try { localStorage.setItem(key(name), JSON.stringify(l)); } catch { /* storage blocked */ } return l; });
}
export function forgetLook(name) { memo.delete(String(name).toLowerCase()); }

/** The look of the whole site (its owner's choice) is shown on every page that belongs to nobody in particular. */
export const SITE = '~site';
export function siteLook(look) {
  const l = look ? clean(look) : null;
  try { localStorage.setItem(key(SITE), JSON.stringify(l)); } catch { /* storage blocked */ }
  return l;
}

/** Applies a project's (or the organization's) density and custom CSS. The colours come from applyLook. */
export function brand(b = {}) {
  root.dataset.density = b.density === 'compact' ? 'compact' : 'comfortable';
  brandStyle.textContent = b.css || '';
}
