import { h, icon, toast, modal, confirmBox, copy, fill } from '../ui.js';
import { S, api, href, go } from '../api.js';
import { brand } from '../brand.js';

// Folders and projects on a free deployment. Everything shown here comes from the server already filtered to what
// the signed-in person (or an anonymous visitor) may see; buttons only appear for what they may do, and the server
// checks every action again.
const VIS = {
  public: ['globe', 'Public', 'Anyone can read it, even without an account.'],
  private: ['lock', 'Private', 'Only the people you add.'],
  inherit: ['folder', 'Same as its folder', 'Uses the folder\'s visibility and its people.'],
  org: ['users', 'Everyone on the server', 'Everyone with an account can read it.'],
};
const LEVEL = { read: 1, write: 2, admin: 3 };
const enc = (p) => encodeURIComponent(p);
const link = (it) => (it.kind === 'folder' ? `#/f/${enc(it.path)}` : href('/p/' + it.path));

function item(it) {
  const x = VIS[it.visibility] || VIS.private;
  return h('a', { class: 'proj', href: link(it) },
    h('div', { class: 'pico' }, icon(it.kind === 'folder' ? 'folder' : 'code')),
    h('div', { class: 'proj-top' },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, it.path || it.name), h('div', { class: 'desc' }, it.kind === 'folder' ? 'Folder' : 'Project')),
      h('div', { class: 'meta' }, h('span', { class: 'badge' }, icon(x[0]), x[1]))));
}

const full = (parent, name) => (parent ? parent + '/' + name : name);

async function create(kind, parent) {
  const name = h('input', { class: 'input', placeholder: kind === 'folder' ? 'team-name' : 'project-name', maxlength: 64 });
  const options = parent ? ['inherit', 'private', 'public'] : ['private', 'public'];
  let vis = options[0];
  let made = null;
  const choices = h('div', { class: 'choices' });
  const draw = () => choices.replaceChildren(...options.map((k) => h('div', { class: 'choice' + (vis === k ? ' on' : ''), onclick: () => { vis = k; draw(); } },
    h('b', {}, icon(VIS[k][0]), VIS[k][1]), h('span', { class: 'hint' }, VIS[k][2]))));
  draw();
  const ok = await modal(kind === 'folder' ? 'New folder' : 'New project',
    h('div', { class: 'col' },
      h('div', { class: 'field' }, h('label', {}, 'Name'), name, h('span', { class: 'hint' }, 'Letters, digits, dot, dash and underscore.')),
      h('div', { class: 'field' }, h('label', {}, 'Who can see it'), choices)),
    [{ label: 'Cancel', value: false }, { label: 'Create', class: 'primary', run: async () => {
      try { made = await api(kind === 'folder' ? '/folders' : '/repos', { method: 'POST', body: { parent, name: name.value.trim(), visibility: vis } }); return true; } catch (e) { toast(e.message, true); return false; }
    } }]);
  return ok ? (made && made.path) || full(parent, name.value.trim()) : null;
}

export async function foldersPage(view, path = '') {
  brand({ css: S.org.customCss });
  if (!path) return rootsPage(view);
  const data = await api('/node/' + path.split('/').map(enc).join('/'));
  const n = data.node, level = LEVEL[data.level] || 0;
  document.title = `${path} · ${S.org.name || 'Pry'}`;
  const crumbs = (n.folder ? n.folder.split('/') : []).map((seg, i, all) => h('a', { href: `#/f/${enc(all.slice(0, i + 1).join('/'))}` }, seg)).concat(path.split('/').map((seg, i, all) => (n.folder ? seg : h('a', { href: `#/f/${enc(all.slice(0, i + 1).join('/'))}` }, seg))));
  const isRepo = n.kind === 'repo';
  const kids = isRepo ? h('div', { class: 'row' }, h('a', { class: 'btn primary', href: href('/p/' + path) }, icon('code'), 'Open the project')) : h('div', { class: 'grid' }, (data.children || []).length ? data.children.map((c) => item({ ...c, path: c.path || full(path, c.name) })) : h('div', { class: 'empty' }, h('p', { class: 'muted' }, 'Nothing here yet.')));
  const vis = VIS[n.visibility] || VIS.private;
  const head = h('div', { class: 'row wrap', style: { gap: '10px', marginBottom: '16px' } },
    h('h2', { style: { margin: 0 } }, icon(isRepo ? 'code' : 'folder'), ' ', crumbs.flatMap((c, i) => (i ? [' / ', c] : [c]))),
    h('span', { class: 'badge' }, icon(vis[0]), vis[1]), h('span', { class: 'spacer' }),
    level >= 2 && !isRepo ? [h('button', { class: 'btn sm', onclick: async () => { const p = await create('folder', path); if (p) go('/f/' + enc(p)); } }, icon('plus'), 'Folder'),
      h('button', { class: 'btn sm', title: 'Put a project you already have into this folder', onclick: () => addExisting(path) }, icon('folder'), 'Add existing project'),
      h('button', { class: 'btn sm primary', onclick: async () => { const p = await create('repo', path); if (p) { if (S.free) await showHowToPush(p); go('/p/' + p); } } }, icon('plus'), 'New project')] : null);
  const box = h('div', { class: 'col' }, head, kids);
  if (level >= 3) box.append(accessCard(path, n, isRepo));
  if (level >= 3 && isRepo) box.append(moveCard(path, n));
  fill(view, box);
}

async function rootsPage(view) {
  const [roots, shared] = S.user ? await Promise.all([api('/roots'), api('/shared')]) : [{ items: [] }, { items: [] }];
  const open = !S.user && S.free ? await api('/explore').catch(() => ({ folders: [], projects: [] })) : { folders: [], projects: [] }; // what anyone may browse
  const rows = (list, empty) => (list.length ? list.map(item) : h('p', { class: 'muted' }, empty));
  const head = h('div', { class: 'row wrap', style: { gap: '10px', marginBottom: '16px' } },
    h('h2', { style: { margin: 0 } }, S.user ? 'Your folders' : open.folders.length || open.projects.length ? 'Public folders and projects' : 'Welcome'), h('span', { class: 'spacer' }),
    S.user ? h('button', { class: 'btn sm primary', onclick: async () => { const p = await create('folder', ''); if (p) go('/f/' + enc(p)); } }, icon('plus'), 'New folder') : null);
  const kids = [head];
  if (!S.user) {
    if (open.folders.length || open.projects.length) {
      kids.push(h('div', { class: 'grid' }, [...open.folders.map((f) => item({ ...f, name: f.path })), ...open.projects.map(item)]));
      kids.push(h('p', { class: 'hint' }, 'Everything here is public. Sign in to see your own folders and the ones shared with you.'));
    }
    kids.push(h('div', { class: 'card pad col' },
      h('p', { style: { margin: 0 } }, open.folders.length || open.projects.length ? 'Have an account?' : 'Sign in to see your folders and projects, or open a public project by its address, like ', open.folders.length || open.projects.length ? '' : h('code', {}, `${location.origin}/#/p/you%2Fproject`), open.folders.length || open.projects.length ? '' : '.'),
      h('div', { class: 'row' }, S.signup ? h('a', { class: 'btn primary', href: '#/signup' }, 'Create an account') : null, h('a', { class: 'btn', href: '#/login' }, 'Sign in'))));
  } else {
    kids.push(h('div', { class: 'grid' }, rows(roots.items || [], 'No folders yet. Create one, then open it and use Add existing project, or New project.')));
    if ((shared.items || []).length) kids.push(h('h3', { class: 'shead' }, 'Shared with you'), h('div', { class: 'grid' }, rows(shared.items, '')));
    if (S.free) kids.push(connectCard());
    if (S.mode === 'org' && S.user?.role === 'owner' && !S.free) kids.push(h('div', { class: 'card pad row wrap' }, icon('users'), h('span', { class: 'grow' }, 'Accounts, tokens and the server\'s name: '), h('a', { class: 'btn sm', href: '#/org' }, 'People & server settings')));
  }
  fill(view, h('div', { class: 'col' }, kids));
}

function connectCard() {
  const cmd = `pry connect ${location.origin}`;
  return h('div', { class: 'card pad col' },
    h('b', {}, 'Use it from your computer'),
    h('pre', { class: 'cmd' }, `${cmd}\npry save -m "my first moment"\npry push ${location.origin}`),
    h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => copy(cmd, 'Copied') }, icon('copy'), 'Copy the first line')));
}

async function showHowToPush(path) {
  await modal('Send a project here', h('div', { class: 'col' },
    h('p', { class: 'muted', style: { margin: 0 } }, `"${path}" is created. From the project's folder on your computer:`),
    h('pre', { class: 'cmd' }, `pry connect ${location.origin}\npry push ${location.origin}/r/${path}`)),
  [{ label: 'Done', class: 'primary', value: true }]);
}

// Put a project you already have into this folder (local and organization servers). Needs admin on the project.
async function addExisting(path) {
  let repos = [];
  try { repos = await api('/repos'); } catch (e) { return toast(e.message, true); }
  const here = path.toLowerCase();
  const choices = repos.filter((r) => r.access === 'admin' && (r.meta.folder || '').toLowerCase() !== here);
  if (!choices.length) return modal('Add existing project', h('p', { class: 'muted', style: { margin: 0 } }, 'Every project you manage is already in this folder, or you have none yet. Create one with New project, or `pry init` + `pry save` in a terminal.'), [{ label: 'Close', class: 'primary', value: true }]);
  const picked = new Set();
  const list = h('div', { class: 'col', style: { gap: '4px', maxHeight: '320px', overflow: 'auto' } }, choices.map((r) => h('label', { class: 'row', style: { gap: '8px' } },
    h('input', { type: 'checkbox', onchange: (e) => { e.target.checked ? picked.add(r.name) : picked.delete(r.name); } }),
    h('b', {}, r.name), r.meta.folder ? h('span', { class: 'hint' }, 'now in ' + r.meta.folder) : h('span', { class: 'hint' }, 'not in a folder'))));
  const ok = await modal('Add existing projects to ' + path, h('div', { class: 'col' },
    h('p', { class: 'hint', style: { margin: 0 } }, 'Everyone in this folder will be able to open the projects you add. Mark one private afterwards to hide it from them.'), list),
  [{ label: 'Cancel', value: false }, { label: 'Add', class: 'primary', run: async () => {
    if (!picked.size) { toast('Tick at least one project', true); return false; }
    try { for (const name of picked) await api('/node/' + name.split('/').map(enc).join('/') + '/move', { method: 'POST', body: { to: path } }); return true; } catch (e) { toast(e.message, true); return false; }
  } }]);
  if (ok) { toast('Added'); location.reload(); }
}

// Move a project into a folder, or out of it (its name never changes).
async function folderChoices() {
  try { return (await api('/folders')).items || []; } catch { return []; }
}

function moveCard(path, n) {
  const box = h('div', { class: 'card pad col' }, h('b', {}, icon('folder'), ' Folder'));
  const to = h('select', { class: 'select' }, h('option', { value: '' }, 'No folder'));
  folderChoices().then((list) => {
    const paths = new Set(list.map((f) => f.path));
    if (n.folder) paths.add(n.folder);
    [...paths].sort().forEach((p) => to.append(h('option', { value: p, selected: p === n.folder }, p)));
  });
  box.append(
    h('p', { class: 'hint', style: { margin: 0 } }, 'Everyone in a folder can open the projects in it. Mark a project private afterwards to hide it from them.'),
    h('div', { class: 'row wrap' }, to, h('button', { class: 'btn sm primary', onclick: async () => {
      try { await api('/node/' + path.split('/').map(enc).join('/') + '/move', { method: 'POST', body: { to: to.value } }); toast('Moved'); location.reload(); } catch (e) { toast(e.message, true); }
    } }, 'Move')));
  return box;
}

// People and visibility. Shown only to admins; the server enforces it regardless.
function accessCard(path, n, isRepo) {
  const url = '/node/' + path.split('/').map(enc).join('/');
  const withPeople = S.mode === 'org' || S.free; // the local server has one user: nobody to add
  const people = Object.entries(n.people || {});
  const user = h('input', { class: 'input', placeholder: 'username' });
  const role = h('select', { class: 'select' }, ['read', 'write', 'admin'].map((r) => h('option', { value: r }, r)));
  const hasParent = path.includes('/') || (isRepo && n.folder);
  const vis = h('select', { class: 'select', onchange: async (e) => { try { await api(url + '/visibility', { method: 'PUT', body: { visibility: e.target.value } }); toast('Saved'); location.reload(); } catch (err) { toast(err.message, true); e.target.value = n.visibility; } } },
    (hasParent ? ['inherit', 'private', 'public'] : ['private', 'public']).map((k) => h('option', { value: k, selected: n.visibility === k }, VIS[k][1])));
  const set = async (u, r) => { try { await api(url + '/people', { method: 'PUT', body: { user: u, role: r } }); toast(r ? 'Added' : 'Removed'); location.reload(); } catch (e) { toast(e.message, true); } };
  const card = h('div', { class: 'card pad col' });
  if (withPeople) {
    card.append(
      h('b', {}, icon('users'), ' People'),
      h('p', { class: 'hint', style: { margin: 0 } }, isRepo ? 'Set to Private to hide this project from the folder\'s people: only the people listed here can open it, whether or not they are in the folder.' : 'Everyone listed here can open everything in this folder, including projects added later. A project set to private hides from them unless you list them on the project itself.'),
      people.length ? h('table', { class: 'table' }, h('tbody', {}, people.map(([u, r]) => h('tr', {}, h('td', {}, u), h('td', {}, h('span', { class: 'badge' }, r)),
        h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn sm danger', onclick: () => set(u, null) }, icon('trash'))))))) : h('p', { class: 'muted', style: { margin: 0 } }, 'Only you so far.'),
      h('div', { class: 'row wrap' }, user, role, h('button', { class: 'btn sm primary', onclick: () => user.value.trim() && set(user.value.trim(), role.value) }, icon('plus'), 'Add')));
  } else {
    card.append(h('b', {}, icon('lock'), isRepo ? ' Project' : ' Folder'),
      h('p', { class: 'muted', style: { margin: 0 } }, 'This server is only for you, so there are no people to add. Folders group your projects; on a server shared with other people, everyone you add to a folder can open all of it.'));
  }
  if (withPeople) card.append(h('div', { class: 'row wrap' }, h('span', { class: 'muted' }, isRepo ? 'Who can see this project' : 'Folder visibility'), vis));
  if (!isRepo) {
    const ask = S.free
      ? `"${path}" and everything in it moves to the trash and can be restored for a while.`
      : `"${path}" and the folders inside it are removed. The projects inside are NOT deleted: they leave the folder and become private, and you can put them in another folder.`;
    card.append(h('div', { class: 'row' }, h('button', { class: 'btn sm danger', onclick: async () => {
      if (!await confirmBox('Delete this folder?', ask, 'Delete folder', true)) return;
      try { await api(url, { method: 'DELETE' }); toast(S.free ? 'Moved to the trash' : 'Folder deleted'); const up = path.split('/').slice(0, -1).join('/'); go(up ? '/f/' + enc(up) : '/f'); } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Delete folder')));
  } else if (S.free) {
    card.append(h('div', { class: 'row' }, h('button', { class: 'btn sm danger', onclick: async () => {
      if (!await confirmBox('Delete this project?', `"${path}" moves to the trash and can be restored for a while.`, 'Delete', true)) return;
      try { await api(url, { method: 'DELETE' }); toast('Moved to the trash'); go('/'); } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Delete project')));
  } else {
    card.append(h('p', { class: 'hint', style: { margin: 0 } }, 'To delete the project itself, open it and use Settings, then Delete.'));
  }
  return card;
}
