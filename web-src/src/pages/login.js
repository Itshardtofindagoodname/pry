import { h, icon, toast, mark } from '../ui.js';
import { S, api, loadMe, go } from '../api.js';
import { brand } from '../brand.js';

export async function loginPage(view, redraw) {
  brand({ css: S.org.customCss });
  if (S.mode !== 'org') return go('/');
  const token = h('input', { class: 'input', type: 'password', placeholder: 'your access token', autocomplete: 'current-password' });
  const submit = async () => {
    try {
      await api('/login', { method: 'POST', body: { token: token.value.trim() }, quiet: true });
      await loadMe(); redraw(); go('/');
    } catch (e) { toast(e.message, true); }
  };
  token.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  view.replaceChildren(h('div', { class: 'card login col' },
    h('div', { class: 'brand' }, h('span', { class: 'logo' }, mark(S.org.icon)), S.org.name || 'Pry'),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Paste your access token. The owner of this server can create one for you under Folders → People & server settings, or with `pry invite <name>` in a terminal.'),
    h('div', { class: 'field' }, h('label', {}, 'Access token'), token),
    h('button', { class: 'btn primary', onclick: submit }, icon('lock'), 'Sign in'),
    h('a', { class: 'small muted', href: '#/' }, 'Browse public projects instead')));
  token.focus();
}
