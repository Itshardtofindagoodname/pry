// Deleted projects wait here until their time is up. Open to local users and to organization owners.
import { h, ago, toast, confirmBox, plural } from '../ui.js';
import { S, api } from '../api.js';
import { brand } from '../brand.js';

export async function deletedPage(view) {
  brand({ css: S.org.customCss });
  if (S.mode === 'org' && !S.free && S.user?.role !== 'owner') throw new Error('Only an owner can see deleted projects.');
  const org = (await api('/org')).org;
  let days = org.trashDays ?? 30;
  const list = h('div', { class: 'del-list' });

  const keep = h('input', { class: 'input', type: 'number', min: 0, max: 3650, value: days, 'aria-label': 'Days to keep deleted projects', onchange: async e => {
    const n = Math.round(Number(e.target.value));
    if (!(n >= 0 && n <= 3650)) { e.target.value = days; return toast('Use 0 to 3650 days', true); }
    if (n === 0 && !await confirmBox('Erase right away?', 'Deleted projects will no longer be kept, and anything waiting here is erased now.', 'Erase right away', true)) { e.target.value = days; return; }
    try { await api('/org', { method: 'PUT', body: { ...org, trashDays: n } }); days = org.trashDays = n; toast(n ? `Kept for ${plural(n, 'day', 'days')}` : 'Deleted projects are erased right away'); draw(); }
    catch (err) { toast(err.message, true); e.target.value = days; }
  } });

  async function draw() {
    const items = await api('/trash');
    list.replaceChildren(...(items.length ? items : [null]).map(t => !t
      ? h('div', { class: 'del-empty' }, h('h2', {}, 'Nothing deleted'), h('p', {}, 'A project you delete waits here. You can bring it back until its time is up.'))
      : h('div', { class: 'del-row' },
        h('div', { class: 'del-name' }, h('b', {}, t.name), h('span', { class: 'dim' }, `Deleted ${ago(t.deleted)}${days ? ', erased ' + left(t, days) : ', erased now'}`)),
        h('button', { class: 'link', onclick: () => restore(t) }, 'Restore'),
        h('button', { class: 'link danger', onclick: () => purge(t) }, 'Erase for good'))));
  }
  const left = (t, d) => {
    const secs = t.deleted + d * 86400 - Date.now() / 1000;
    return secs <= 0 ? 'soon' : secs < 86400 ? 'in under a day' : 'in ' + plural(Math.ceil(secs / 86400), 'day', 'days');
  };
  async function restore(t) {
    try { await api(`/trash/${encodeURIComponent(t.id)}/restore`, { method: 'POST', body: {} }); toast(t.name + ' restored'); draw(); } catch (e) { toast(e.message, true); }
  }
  async function purge(t) {
    if (!await confirmBox('Erase ' + t.name + ' for good?', 'Its whole history is removed from this server and cannot be brought back.', 'Erase forever', true)) return;
    try { await api(`/trash/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); toast(t.name + ' erased'); draw(); } catch (e) { toast(e.message, true); }
  }

  view.replaceChildren(h('div', { class: 'del-page' },
    h('h1', { class: 'del-h' }, 'Deleted'),
    h('p', { class: 'del-keep' }, 'Deleted projects are kept for ', keep, ' days, then erased. 0 erases them right away.'),
    list));
  await draw();
}
