import { h, icon, modal, confirmBox, toast, copy } from '../ui.js';
import { S, api } from '../api.js';
import { brand } from '../brand.js';

export async function orgPage(view) {
  const data = await api('/org');
  const o = JSON.parse(JSON.stringify(data.org));
  const owner = S.user?.role === 'owner';
  brand({ css: o.customCss });

  const text = (k, ph, extra = {}) => h('input', { class: 'input', value: o[k] || '', placeholder: ph, disabled: !owner, oninput: e => { o[k] = e.target.value; }, ...extra });
  const access = h('select', { class: 'select', disabled: !owner, onchange: e => { o.defaultAccess = e.target.value; } },
    [['none', 'no access unless added to the project'], ['read', 'read'], ['write', 'read & write']].map(([v, l]) => h('option', { value: v, selected: o.defaultAccess === v }, l)));
  const css = h('textarea', { class: 'input', rows: 7, spellcheck: false, disabled: !owner, value: o.customCss || '', placeholder: '/* restyle the whole site */\n:root { --radius: 4px; }', oninput: e => { o.customCss = e.target.value; brand({ css: o.customCss }); } });

  const save = async () => {
    try { const saved = await api('/org', { method: 'PUT', body: o }); Object.assign(S.org, saved); toast('Saved'); location.reload(); }
    catch (e) { toast(e.message, true); }
  };

  const people = h('div', {});
  const drawPeople = (users) => people.replaceChildren(h('div', { class: 'card', style: { overflow: 'hidden' } }, h('table', { class: 'table' }, h('tbody', {}, users.map(u => h('tr', {},
    h('td', {}, icon('users', 'ficon'), u.name, S.user && u.name === S.user.name ? h('span', { class: 'chip plain', style: { marginLeft: '8px' } }, 'you') : null),
    h('td', {}, h('span', { class: 'badge' }, u.role)),
    h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
      owner || (S.user && u.name === S.user.name) ? h('button', { class: 'btn sm', onclick: () => rotate(u.name) }, 'New token') : null, ' ',
      owner && S.user && u.name !== S.user.name ? h('button', { class: 'btn sm danger', onclick: () => remove(u.name) }, icon('trash')) : null)))))));

  async function refresh() { drawPeople((await api('/org')).users); }
  async function showToken(title, name, token) {
    await modal(title, h('div', { class: 'col' },
      h('p', { class: 'muted', style: { margin: 0 } }, `This is ${name}'s access token. It is shown only once - copy it now.`),
      h('pre', { class: 'cmd' }, token),
      h('p', { class: 'hint', style: { margin: 0 } }, 'In a terminal: ', h('code', {}, `pry login ${location.origin} ${token}`))),
    [{ label: 'Copy token', run: async () => { await copy(token, 'Token copied'); return false; } }, { label: 'Done', class: 'primary', value: true }]);
  }
  async function invite() {
    const name = h('input', { class: 'input', placeholder: 'username' });
    const role = h('select', { class: 'select' }, h('option', { value: 'member' }, 'Member - sees only what they are given'), h('option', { value: 'owner' }, 'Owner - full control'));
    const ok = await modal('Add a person', h('div', { class: 'col' }, h('div', { class: 'field' }, h('label', {}, 'Username'), name), h('div', { class: 'field' }, h('label', {}, 'Role'), role)),
      [{ label: 'Cancel', value: false }, { label: 'Add', class: 'primary', run: async () => { try { return await api('/users', { method: 'POST', body: { name: name.value.trim(), role: role.value } }); } catch (e) { toast(e.message, true); return false; } } }]);
    if (ok && ok.token) { await showToken('Welcome ' + ok.name, ok.name, ok.token); refresh(); }
  }
  async function rotate(n) {
    if (!await confirmBox('Make a new token?', `The old token for ${n} stops working immediately.`, 'New token')) return;
    try { const r = await api(`/users/${encodeURIComponent(n)}/token`, { method: 'POST', body: {} }); await showToken('New token', n, r.token); } catch (e) { toast(e.message, true); }
  }
  async function remove(n) {
    if (!await confirmBox('Remove ' + n + '?', 'They lose access immediately. Their past work stays in history.', 'Remove', true)) return;
    try { await api(`/users/${encodeURIComponent(n)}`, { method: 'DELETE' }); refresh(); } catch (e) { toast(e.message, true); }
  }

  view.replaceChildren(h('div', { class: 'col', style: { gap: '22px', maxWidth: '860px' } },
    h('div', {}, h('h1', {}, 'Organization'), h('p', { class: 'muted', style: { margin: '4px 0 0' } }, 'Name, access and the people who can use this server.')),
    h('section', { class: 'card pad col' },
      h('h2', {}, 'Branding'),
      h('div', { class: 'field' }, h('label', {}, 'Name'), text('name', 'My Org')),
      h('div', { class: 'field' }, h('label', {}, 'Custom CSS for the whole site'), css),
      h('div', { class: 'col' },
        h('div', { class: 'field' }, h('label', {}, 'Projects shared with the organization give every member'), access),
        h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: !!o.allowPublic, disabled: !owner, onchange: e => { o.allowPublic = e.target.checked; } }), 'Allow public projects (visible without signing in)')),
      owner ? h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, h('button', { class: 'btn primary', onclick: save }, icon('check'), 'Save')) : h('div', { class: 'hint' }, 'Only owners can change these.')),
    h('section', { class: 'col' },
      h('div', { class: 'row' }, h('h2', {}, 'People'), h('span', { class: 'spacer' }), owner && h('button', { class: 'btn primary', onclick: invite }, icon('plus'), 'Add person')),
      people)));
  drawPeople(data.users);
}
