import { h, icon, human, modal, confirmBox, toast, copy } from '../ui.js';
import { S, api, go } from '../api.js';
import { brand } from '../brand.js';
import { visChoices, ratioOf } from './home.js';

const SECTIONS = [['files', 'Files'], ['readme', 'Markdown files'], ['timeline', 'Timeline tab'], ['lanes', 'Lanes & marks tab'], ['stats', 'Stats strip'], ['pulls', 'Pull requests tab'], ['issues', 'Issues tab'], ['forks', 'Forks tab']];

export async function settingsPage(box, R) {
  if (!R.isAdmin) throw new Error('Only project admins can open settings.');
  const m = JSON.parse(JSON.stringify(await api(`/r/${R.name}/meta`)));
  m.collaborators = m.collaborators || {};
  m.editor = m.editor || { tabSize: 2, wrap: false, lint: true };
  m.docsMode = m.docsMode === 'primary' ? 'primary' : 'tabs';
  // every .md file in the project, for the "primary file" picker (a missing tree just leaves the current choice)
  const docs = R.card.empty ? [] : (await api(`/r/${R.name}/tree?${R.refQ({})}`).catch(() => null))?.docs || [];
  const primary = h('select', { class: 'select', onchange: e => { m.readme = e.target.value; } },
    [['', 'Automatic (README.md)'], ...[...new Set([m.readme, ...docs].filter(Boolean))].map(p => [p, p])].map(([v, label]) => h('option', { value: v, selected: v === (m.readme || '') }, label)));
  const org = S.mode === 'org' ? await api('/org').catch(() => null) : null;
  const folderList = S.folders && !S.free ? (await api('/folders').catch(() => ({ items: [] }))).items : [];

  const text = (key, ph, opts = {}) => h('input', { class: 'input', placeholder: ph || '', value: m[key] || '', oninput: e => { m[key] = e.target.value; }, ...opts });
  const field = (label, el, hint) => h('div', { class: 'field' }, h('label', {}, label), el, hint ? h('span', { class: 'hint' }, hint) : null);
  const listInput = (key, ph) => h('input', { class: 'input', placeholder: ph, value: (m[key] || []).join(', '), oninput: e => { m[key] = e.target.value.split(',').map(s => s.trim()).filter(Boolean); } });
  const seg = (key, options, onpick) => {
    const wrap = h('div', { class: 'choices' });
    const draw = () => wrap.replaceChildren(...options.map(([v, label, hint]) => h('div', { class: 'choice' + (m[key] === v ? ' on' : ''), onclick: () => { m[key] = v; draw(); onpick?.(); } }, h('b', {}, label), hint ? h('span', { class: 'hint' }, hint) : null)));
    draw(); return wrap;
  };
  const folderSel = h('select', { class: 'select' }, h('option', { value: '' }, 'No folder'),
    ...[...new Set([...folderList.map(f => f.path), ...(m.folder ? [m.folder] : [])])].sort().map(p => h('option', { value: p, selected: p === m.folder }, p)));
  const folderBox = h('div', { class: 'row wrap' }, folderSel, h('button', { class: 'btn sm primary', onclick: async () => {
    try { await api(`/node/${R.name.split('/').map(encodeURIComponent).join('/')}/move`, { method: 'POST', body: { to: folderSel.value } }); toast('Moved'); location.reload(); } catch (e) { toast(e.message, true); }
  } }, 'Move'));
  const preview = () => brand({ css: m.customCss, theme: m.theme, density: m.density });

  // links editor
  const linkBox = h('div', { class: 'col' });
  const drawLinks = () => {
    linkBox.replaceChildren(...(m.links || []).map((l, i) => h('div', { class: 'row' },
      h('input', { class: 'input', placeholder: 'Label', value: l.label, style: { maxWidth: '180px' }, oninput: e => { l.label = e.target.value; } }),
      h('input', { class: 'input', placeholder: 'https://…', value: l.url, oninput: e => { l.url = e.target.value; } }),
      h('button', { class: 'btn ghost sm', onclick: () => { m.links.splice(i, 1); drawLinks(); } }, icon('x')))),
    h('button', { class: 'btn sm', style: { alignSelf: 'flex-start' }, onclick: () => { (m.links = m.links || []).push({ label: '', url: 'https://' }); drawLinks(); } }, icon('plus'), 'Add link'));
  };
  drawLinks();

  // look & feel
  const isLogo = () => m.icon && m.icon !== 'pry';
  const logoIn = h('input', { class: 'input', style: { maxWidth: '320px' }, placeholder: 'logo.png', value: isLogo() ? m.icon : '', disabled: !isLogo(), oninput: e => { m.icon = e.target.value.trim(); } });
  const iconSel = h('select', { class: 'select', style: { maxWidth: '320px' }, onchange: e => { const on = e.target.value === 'logo'; logoIn.disabled = !on; m.icon = on ? logoIn.value.trim() : 'pry'; if (on) logoIn.focus(); } },
    h('option', { value: 'pry', selected: !isLogo() }, 'Pry icon'), h('option', { value: 'logo', selected: isLogo() }, 'My project logo'));
  const hidden = h('div', { class: 'row wrap', style: { gap: '18px' } }, SECTIONS.map(([k, label]) => h('label', { class: 'toggle' },
    h('input', { type: 'checkbox', checked: (m.hidden || []).includes(k), onchange: e => { const set = new Set(m.hidden || []); e.target.checked ? set.add(k) : set.delete(k); m.hidden = [...set]; } }), 'Hide ' + label)));
  const css = h('textarea', { class: 'input', rows: 8, spellcheck: false, placeholder: '/* e.g. restyle anything on this project\'s pages */\n.pico { border-radius: 50%; }\n.card { box-shadow: none; }', value: m.customCss || '', oninput: e => { m.customCss = e.target.value; preview(); } });

  // team
  const teamBox = h('div', { class: 'col' });
  const drawTeam = () => {
    const rows = Object.entries(m.collaborators).sort(([a], [b]) => a.localeCompare(b));
    const people = (org?.users || []).map(u => u.name).filter(n => !m.collaborators[n]);
    const who = people.length ? h('select', { class: 'select' }, people.map(n => h('option', { value: n }, n))) : h('input', { class: 'input', placeholder: 'username', style: { maxWidth: '200px' } });
    const role = h('select', { class: 'select' }, ['read', 'write', 'admin'].map(r => h('option', { value: r, selected: r === 'write' }, r)));
    teamBox.replaceChildren(
      rows.length ? h('div', { class: 'card', style: { overflow: 'hidden' } }, h('table', { class: 'table' }, h('tbody', {}, rows.map(([u, r]) => h('tr', {},
        h('td', {}, icon('users', 'ficon'), u),
        h('td', {}, h('select', { class: 'select', onchange: e => { m.collaborators[u] = e.target.value; } }, ['read', 'write', 'admin'].map(x => h('option', { value: x, selected: x === r }, x)))),
        h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn sm danger', onclick: () => { delete m.collaborators[u]; drawTeam(); } }, icon('x')))))))) : h('div', { class: 'hint' }, 'Only organization owners can see this project right now.'),
      h('div', { class: 'row wrap' }, who, role, h('button', { class: 'btn', onclick: () => {
        const name = (who.value || '').trim(); if (!name) return;
        m.collaborators[name] = role.value; drawTeam();
      } }, icon('plus'), 'Add person')),
      h('p', { class: 'hint', style: { margin: 0 } }, h('b', {}, 'read'), ' browse & clone · ', h('b', {}, 'write'), ' also push & edit in the browser · ', h('b', {}, 'admin'), ' also change settings & force-push.'));
  };
  drawTeam();

  const stats = h('div', { class: 'stats', style: { margin: 0 } },
    ...[['On disk', human(R.card.stored)], ['Unique content', human(R.card.raw)], ['Newest snapshot', human(R.card.logical)], ['Compression', ratioOf(R.card) ? ratioOf(R.card).toFixed(1) + '×' : '-']]
      .map(([k, v]) => h('div', { class: 'card stat' }, h('div', { class: 'v' }, v), h('div', { class: 'k' }, k))));

  const sec = (id, title, sub, ...kids) => h('section', { class: 'card pad col section', id: 's-' + id }, h('div', {}, h('h2', {}, title), sub ? h('div', { class: 'hint' }, sub) : null), ...kids);
  const nav = [['about', 'About'], ['look', 'Look & feel'], ['editor', 'Editor'], ['access', 'Visibility'], ['team', 'Team'], ['storage', 'Storage'], ['danger', 'Danger zone']];

  const save = async () => {
    try {
      const saved = await api(`/r/${R.name}/meta`, { method: 'PUT', body: m });
      toast('Settings saved'); preview();
      Object.assign(R.meta, saved);
      go(`/p/${R.name}/settings`);
    } catch (e) { toast(e.message, true); }
  };

  box.replaceChildren(h('div', { class: 'settings' },
    h('nav', { class: 'sidenav' }, nav.map(([id, label]) => h('a', { href: '#', onclick: e => { e.preventDefault(); document.getElementById('s-' + id)?.scrollIntoView({ behavior: 'smooth' }); } }, label))),
    h('div', { class: 'col', style: { gap: '18px' } },
      sec('about', 'About', 'What people see at the top of the project.',
        field('Description', text('description', 'One line about the project'), 'Up to 500 characters.'),
        h('div', { class: 'row wrap' }, h('div', { class: 'field grow' }, h('label', {}, 'Website'), text('website', 'https://…')), h('div', { class: 'field grow' }, h('label', {}, 'License'), text('license', 'MIT, Apache-2.0, proprietary…'))),
        field('Topics', listInput('topics', 'go, cli, notes'), 'Comma separated tags shown as chips and searchable on the home page.'),
        field('Announcement banner', text('banner', 'e.g. v2 is in beta - please report bugs'), 'A highlighted line across the top of the project.'),
        field('Pinned files', listInput('pinned', 'README.md, docs/guide.md'), 'Shown as quick links above the file list.'),
        field('Markdown files on the project page', seg('docsMode', [['tabs', 'All .md files, as tabs', 'default'], ['primary', 'Only the primary file']]),
          'Shown under the file list. To turn them off completely, tick "Hide Markdown files" under Look & feel, Sections.'),
        field('Primary Markdown file', primary, 'Shown first (and alone in "only the primary file" mode). Automatic uses README.md.'),
        field('Links', linkBox)),
      sec('look', 'Look & feel', 'Make the project yours. Changes preview live; Save to keep them.',
        field('Icon', h('div', { class: 'col', style: { gap: '8px' } }, iconSel, logoIn), 'Pry icon, or an image from this project (png, jpg, svg, webp, gif, ico), for example assets/logo.png. It must be saved in the project first.'),
        field('Density', seg('density', [['comfortable', 'Comfortable'], ['compact', 'Compact', 'tighter spacing']], preview)),
        field('Sections', hidden),
        field('Custom CSS', css, 'Applies only on this project\'s pages. Colours and spacing are variables like --accent, --surface, --radius, --pad.')),
      sec('editor', 'Editor', 'How the in-browser editor behaves for everyone on this project.',
        h('div', { class: 'row wrap', style: { gap: '22px' } },
          h('label', { class: 'toggle' }, 'Tab size', h('select', { class: 'select', onchange: e => { m.editor.tabSize = +e.target.value; } }, [2, 3, 4, 8].map(n => h('option', { value: n, selected: m.editor.tabSize === n }, n)))),
          h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: !!m.editor.wrap, onchange: e => { m.editor.wrap = e.target.checked; } }), 'Wrap long lines'),
          h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: m.editor.lint !== false, onchange: e => { m.editor.lint = e.target.checked; } }), 'Show lint problems (syntax, style, leaked secrets)'))),
      sec('access', 'Visibility', S.mode === 'org' ? 'Who can find and read this project. "Same as folder" uses the people of the folder it is in.' : 'Only you use this server, so you can see everything. This matters when the project is shared on a server with other people.',
        seg('visibility', visChoices(m.visibility, !!m.folder).map(([k, v]) => [k, [icon(v.icon), v.label], v.text])),
        h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: !!m.archived, onchange: e => { m.archived = e.target.checked; } }), h('span', {}, h('b', {}, 'Archive'), ' - make the project read-only (history stays intact)'))),
      S.folders && !S.free ? sec('folder', 'Folder', 'Everyone you add to a folder can open every project in it. Moving a project keeps private projects private.', folderBox) : null,
      sec('team', 'Team', S.mode === 'org' ? 'People who can open this project on top of the folder\'s people. Server owners always have full access.' : 'Only you use this server, so there is nobody to add here. People matter when the project is shared on a server with others.', teamBox),
      sec('storage', 'Storage', 'Everything is stored once, deduplicated, and compressed - losslessly.', stats,
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn', onclick: async () => {
            try { const r = await api(`/r/${R.name}/squeeze`, { method: 'POST', body: {} }); toast(`Squeezed ${human(r.Before)} → ${human(r.After)}`); setTimeout(() => location.reload(), 900); } catch (e) { toast(e.message, true); }
          } }, icon('zap'), 'Squeeze now (max compression)'),
          h('a', { class: 'btn', href: `/api/r/${R.name}/archive` }, icon('download'), 'Download latest as .zip'))),
      sec('danger', 'Danger zone', null, h('div', { class: 'card pad danger-zone row wrap' }, h('div', { class: 'grow' }, h('b', {}, 'Delete this project'), h('div', { class: 'hint' }, 'Moves the project to Deleted projects, where an owner can restore it. Local copies on your machines are not touched.')),
        h('button', { class: 'btn danger', onclick: () => del(R) }, icon('trash'), 'Delete…'))),
      h('div', { class: 'row', style: { position: 'sticky', bottom: '14px', justifyContent: 'flex-end' } },
        h('button', { class: 'btn', onclick: () => go(`/p/${R.name}/settings`) }, 'Discard'), h('button', { class: 'btn primary', onclick: save }, icon('check'), 'Save changes')))));
}

async function del(R) {
  const input = h('input', { class: 'input', placeholder: R.name });
  const ok = await modal('Delete ' + R.name + '?', h('div', { class: 'col' }, h('p', { class: 'muted', style: { margin: 0 } }, 'It moves to Deleted in the top bar, where an owner can restore it. Type the project name to confirm.'), input),
    [{ label: 'Cancel', value: false }, { label: 'Delete', class: 'danger solid', run: () => input.value === R.name || (toast('The name does not match', true), false) }]);
  if (!ok) return;
  try { await api(`/r/${R.name}?confirm=${encodeURIComponent(R.name)}`, { method: 'DELETE' }); toast('Project deleted'); go('/'); } catch (e) { toast(e.message, true); }
}
