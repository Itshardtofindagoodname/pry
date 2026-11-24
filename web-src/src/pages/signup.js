import { h, icon, toast, copy, mark } from '../ui.js';
import { S, api, loadMe, go } from '../api.js';
import { brand } from '../brand.js';

// Create an account on a free deployment. The token is shown once; the server keeps only a hash of it.
export async function signupPage(view, redraw) {
  brand({ css: S.org.customCss });
  if (!S.free) return go('/login');
  const name = h('input', { class: 'input', placeholder: 'yourname', autocomplete: 'username', maxlength: 64 });
  const card = h('div', { class: 'card login col' });
  const form = () => card.replaceChildren(
    h('div', { class: 'brand' }, h('span', { class: 'logo' }, mark(S.org.icon)), S.org.name || 'Pry'),
    S.signup
      ? [h('p', { class: 'muted', style: { margin: 0 } }, 'Pick a username. You get a private access token instead of a password; keep it somewhere safe.'),
        h('div', { class: 'field' }, h('label', {}, 'Username'), name, h('span', { class: 'hint' }, 'Letters, digits, dot, dash and underscore.')),
        h('button', { class: 'btn primary', onclick: submit }, icon('users'), 'Create account')]
      : h('p', { class: 'muted', style: { margin: 0 } }, 'This server is not accepting new accounts. Ask its owner for an invitation.'),
    h('a', { class: 'small muted', href: '#/login' }, 'I already have a token'),
    h('a', { class: 'small muted', href: '#/' }, 'Browse public projects instead'));
  async function submit() {
    let made;
    try { made = await api('/signup', { method: 'POST', body: { name: name.value.trim() }, quiet: true }); } catch (e) { return toast(e.message, true); }
    shown(made);
  }
  function shown({ name: user, token }) {
    let saved = false;
    const done = h('button', { class: 'btn primary', disabled: true, onclick: async () => {
      try { await api('/login', { method: 'POST', body: { token }, quiet: true }); await loadMe(); redraw(); go('/'); } catch (e) { toast(e.message, true); }
    } }, 'Continue');
    card.replaceChildren(
      h('h2', { style: { margin: 0 } }, `Welcome, ${user}`),
      h('p', { class: 'muted', style: { margin: 0 } }, 'This is your access token. It is shown only this once and cannot be recovered. Copy it into a password manager now.'),
      h('pre', { class: 'cmd' }, token),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => copy(token, 'Token copied') }, icon('copy'), 'Copy token')),
      h('p', { class: 'hint', style: { margin: 0 } }, 'In a terminal: ', h('code', {}, `pry connect ${location.origin} ${token}`)),
      h('label', { class: 'row', style: { gap: '8px' } },
        h('input', { type: 'checkbox', onchange: (e) => { saved = e.target.checked; done.disabled = !saved; } }), 'I have saved my token'),
      done);
  }
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  form();
  view.replaceChildren(card);
  name.focus();
}
