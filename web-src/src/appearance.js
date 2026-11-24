import { h, icon, modal, toast } from './ui.js';
import { THEMES, SURFACES, themeDecls, themeAllowed } from './themes.js';
import { applyLook, getLook, forgetLook } from './brand.js';
import { S, api, loadMe } from './api.js';

// The appearance studio: the signed-in person picks the theme and surface of their own pages. Every choice previews on the
// whole page at once; Save stores it in their profile, and from then on everyone who opens their pages sees it.
export async function openAppearance() {
  if (!S.user) return;
  const name = S.user.name;
  const u = await api('/users/' + encodeURIComponent(name)).catch(e => { toast(e.message, true); return null; });
  if (!u) return;
  const before = getLook();
  const pick = { theme: u.profile.theme || before.theme, surface: u.profile.surface || before.surface };
  let saved = false;

  // a little scene drawn with the real component classes, so a tile shows exactly what the choice does
  const scene = (theme, surface) => h('span', { class: 'tile-art', 'data-surface': surface, style: themeDecls(theme) },
    h('span', { class: 'card tile-card' }, h('i', { class: 'tile-line' }), h('i', { class: 'tile-line short' })),
    h('span', { class: 'btn primary tile-btn' }));

  const themes = h('div', {});
  const surfaces = h('div', { class: 'studio-grid wide' });
  const draw = () => {
    const group = (mode, label) => [h('h3', { class: 'studio-h' }, label),
      h('div', { class: 'studio-grid' }, THEMES.filter(t => t.mode === mode && themeAllowed(t.key, name)).map(t => h('button', { class: 'tile', 'aria-pressed': String(pick.theme === t.key), title: t.name, onclick: () => { pick.theme = t.key; applyLook(pick); draw(); } },
        scene(t.key, pick.surface), h('span', { class: 'tile-name' }, t.name))))];
    themes.replaceChildren(...group('light', 'Light'), ...group('dark', 'Dark'));
    surfaces.replaceChildren(...SURFACES.map(s => h('button', { class: 'tile', 'aria-pressed': String(pick.surface === s.key), onclick: () => { pick.surface = s.key; applyLook(pick); draw(); } },
      scene(pick.theme, s.key), h('span', { class: 'tile-name' }, s.name), h('span', { class: 'tile-text' }, s.text))));
  };
  draw();
  applyLook(pick);

  const ok = await modal('Appearance', h('div', { class: 'studio col' },
    h('p', { class: 'muted', style: { margin: 0 } }, 'This is how your pages look to everyone who opens them: your profile and the projects under your name. Visitors cannot change it.'),
    h('section', {}, h('h3', { class: 'studio-sec' }, icon('palette'), 'Theme'), themes),
    h('section', {}, h('h3', { class: 'studio-sec' }, icon('layers'), 'Surface'), surfaces)),
  [{ label: 'Cancel', value: false }, { label: 'Save appearance', class: 'primary', run: async () => {
    try {
      await api(`/users/${encodeURIComponent(name)}/profile`, { method: 'PUT', body: { ...u.profile, theme: pick.theme, surface: pick.surface } });
      saved = true; forgetLook(name); toast('Appearance saved'); return true;
    } catch (e) { toast(e.message, true); return false; }
  } }]);
  if (!saved) applyLook(before);
  else loadMe().catch(() => {}).then(() => window.dispatchEvent(new HashChangeEvent('hashchange'))); // the site's look may be this one; draw the page again in the saved look
  return ok;
}
