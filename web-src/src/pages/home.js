import { h, icon, fill, mark, projIcon, human, ago, plural, modal, toast, copy, debounce } from '../ui.js';
import { S, api, go } from '../api.js';
import { brand } from '../brand.js';
import { profileDashboard } from './profile.js';

// The choices for a project. "Same as folder" only makes sense for a project that is in a folder.
export const VIS = {
  public: { icon: 'globe', label: 'Public', text: 'Anyone with the link can read it.' },
  private: { icon: 'lock', label: 'Private', text: 'Only the people you add to the project.' },
  inherit: { icon: 'folder', label: 'Same as folder', text: 'Uses the folder\'s visibility and people.' },
};
// Projects made before folders may still carry the old "everyone on this server" setting: shown, but no longer offered.
const OLD_VIS = { org: { icon: 'users', label: 'Everyone on this server', text: 'Old setting: everyone with an account can read it. Put the project in a folder to share it with chosen people instead.' } };
export const visChoices = (current, inFolder) => Object.entries({ ...(OLD_VIS[current] ? { [current]: OLD_VIS[current] } : {}), ...VIS }).filter(([k]) => k !== 'inherit' || inFolder);

export function visBadge(v) {
  const x = VIS[v] || OLD_VIS[v] || VIS.private;
  return h('span', { class: 'badge' }, icon(x.icon), x.label);
}

export function ratioOf(c) {
  return c.stored > 0 && c.raw > 0 ? c.raw / c.stored : 0;
}

export async function homePage(view) {
  brand({ css: S.org.customCss });
  const dash = S.user ? profileDashboard(S.user.name, { home: true }).catch(() => null) : null; // loads alongside the project list
  const repos = await api('/repos');
  const dashEl = dash ? await dash : null;
  const org = S.org;
  const total = repos.reduce((a, r) => ({ stored: a.stored + r.stored, raw: a.raw + r.raw, files: a.files + r.files, moments: a.moments + r.moments }), { stored: 0, raw: 0, files: 0, moments: 0 });

  const grid = h('div', { class: 'grid enter' }); // the reveal plays once, not on every filter keystroke
  const filter = h('input', { class: 'input', placeholder: 'Filter projects (press / to focus)' });
  const sort = h('select', { class: 'select' }, h('option', { value: 'recent' }, 'Recently updated'), h('option', { value: 'name' }, 'Name'), h('option', { value: 'size' }, 'Size on disk'));

  function draw() {
    const needle = filter.value.trim().toLowerCase();
    let list = repos.filter(r => !needle || (r.name + ' ' + ((r.about && r.about.description) || '') + ' ' + r.meta.description + ' ' + [...(r.about?.tech || []), ...(r.meta.topics || [])].join(' ')).toLowerCase().includes(needle));
    list = [...list].sort((a, b) => sort.value === 'name' ? a.name.localeCompare(b.name) : sort.value === 'size' ? b.stored - a.stored : b.meta.updated - a.meta.updated);
    const pins = list.filter(r => r.meta.featured), rest = list.filter(r => !r.meta.featured);
    grid.replaceChildren(
      ...(pins.length ? [h('h2', { class: 'shead' }, 'Pinned'), ...pins.map((r, i) => row(r, i, true, draw))] : []),
      ...(pins.length && rest.length ? [h('h2', { class: 'shead' }, 'All projects')] : []),
      ...rest.map((r, i) => row(r, pins.length + i, false, draw)));
    if (!list.length && repos.length) grid.replaceChildren(h('div', { class: 'empty' }, h('h3', {}, 'No match'), 'Nothing matches “' + needle + '”.'));
  }
  filter.addEventListener('input', debounce(draw, 80));
  sort.addEventListener('change', draw);
  const key = e => { if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') { e.preventDefault(); filter.focus(); } };
  document.addEventListener('keydown', key);
  const off = () => { if (!location.hash.match(/^#\/?$/)) { document.removeEventListener('keydown', key); window.removeEventListener('hashchange', off); } };
  window.addEventListener('hashchange', off);

  const canCreate = S.mode === 'local' || !!S.user;
  const ledger = h('div', { class: 'ledger' },
    h('div', {}, h('div', { class: 'ledger-n' }, repos.length.toLocaleString()), h('div', { class: 'ledger-k' }, repos.length === 1 ? 'project' : 'projects')),
    repos.length ? h('div', { class: 'ledger-sub' },
      S.free ? null : h('span', {}, h('b', {}, total.moments.toLocaleString()), total.moments === 1 ? ' moment of history' : ' moments of history'),
      h('span', {}, h('b', {}, human(total.stored)), S.free ? ' of this site’s storage' : (total.stored ? ` on disk, ${(total.raw / total.stored).toFixed(1)}× smaller than the files` : ' on disk'))) : null);
  const aside = h('aside', { class: 'home-aside' }, ledger,
    h('div', { class: 'home-tools' }, filter, sort, canCreate && h('button', { class: 'btn primary', onclick: () => newProject() }, icon('plus'), 'New project')));
  fill(view,
    dashEl ? null : h('section', { class: 'hero' }, h('h1', {}, org.name || 'Pry')),
    dashEl,
    h('div', { class: 'home' + (dashEl ? ' after-dash' : '') }, aside, h('div', { class: 'home-main' }, repos.length ? grid : emptyHome(canCreate))));
  draw();
  setTimeout(() => grid.classList.remove('enter'), 1400);
}

// The pin button is a sibling of the link, never inside it: a button in an anchor is invalid HTML.
function row(r, i, lead, redraw) {
  const can = r.access === 'admin', on = !!r.meta.featured;
  const pin = can && h('button', { class: 'pin' + (on ? ' on' : ''), title: on ? 'Unpin' : 'Pin to the top', 'aria-label': (on ? 'Unpin ' : 'Pin ') + r.name, 'aria-pressed': String(on), onclick: async () => {
    try { await api('/r/' + r.name + '/pin', { method: 'PUT', body: { pinned: !on } }); r.meta.featured = !on; toast(on ? 'Unpinned' : 'Pinned'); redraw(); }
    catch (e) { toast(e.message, true); }
  } }, icon('pin'));
  return h('div', { class: 'prow' + (can ? ' pinnable' : '') }, card(r, i, lead), pin);
}

function card(r, i, lead) {
  const m = r.meta;
  const ratio = ratioOf(r);
  const a = r.about || {};
  const description = a.description || m.description;
  const tags = [...new Set([...(a.tech || []), ...(m.topics || [])])];
  const hot = r.last && Date.now() / 1000 - r.last.time < 7 * 86400; // touched this week: its station on the lane glows
  return h('a', { class: 'proj' + (lead ? ' lead' : '') + (hot ? ' hot' : ''), href: '#/p/' + r.name, style: { '--i': Math.min(i, 10) } },
    h('div', { class: 'pico' }, projIcon(r.name, m)),
    h('div', { class: 'proj-top' },
      h('div', { class: 'grow' },
        h('div', { class: 'name' }, r.name, visBadge(m.visibility), m.archived && h('span', { class: 'badge warn' }, icon('archive'), 'Archived')),
        h('div', { class: 'desc' }, description || (r.empty ? 'Empty so far. Push your first moment.' : '')),
        tags.length ? h('div', { class: 'row wrap topics' }, tags.slice(0, 6).map(t => h('span', { class: 'chip' }, t))) : null,
        r.last ? h('div', { class: 'activity small' },
          icon('clock'), h('span', { class: 'when' }, ago(r.last.time)),
          h('span', { class: 'msg' }, r.last.msg.split('\n')[0]),
          r.last.author ? h('span', { class: 'who muted' }, 'by ' + r.last.author) : null) : null),
      h('div', { class: 'meta', title: ratio ? `${ratio.toFixed(1)}× smaller than the raw content` : '' },
        r.last ? h('b', {}, ago(r.last.time)) : null,
        r.stored > 0 ? human(r.stored) + (r.files ? ', ' + plural(r.files, 'file', 'files') : '') : null)));
}

function emptyHome(canCreate) {
  const org = S.mode === 'org';
  return h('div', { class: 'empty card' },
    h('h3', {}, 'No projects yet'),
    h('p', {}, org ? 'Link a folder to this server and push it:' : 'Open a terminal in any folder and run:'),
    h('pre', { class: 'cmd', style: { display: 'inline-block', textAlign: 'left' } }, org ? 'pry init\npry save -m "first moment"\npry push' : 'pry init\npry save -m "first moment"'),
    canCreate ? h('p', {}, 'or ', h('a', { href: '#', onclick: e => { e.preventDefault(); newProject(); } }, 'create an empty project here')) : h('p', {}, h('a', { href: '#/login' }, 'Sign in'), ' to see private projects.'));
}

export async function newProject(inFolder = '') {
  let made = null;
  const name = h('input', { class: 'input', placeholder: 'my-project', pattern: '[A-Za-z0-9._-]+' });
  const desc = h('input', { class: 'input', placeholder: 'What is it? (optional)' });
  let folders = [];
  if (S.folders && !S.free) { try { folders = (await api('/folders')).items || []; } catch { /* no folder choice */ } }
  const folder = h('select', { class: 'select', onchange: () => { vis = folder.value ? 'inherit' : 'private'; draw(); } },
    h('option', { value: '' }, 'No folder'), ...folders.map((f) => h('option', { value: f.path, selected: f.path === inFolder }, f.path)));
  let vis = folder.value ? 'inherit' : 'private';
  const choices = h('div', { class: 'choices' });
  const draw = () => choices.replaceChildren(...visChoices('', !!folder.value).map(([k, v]) =>
    h('div', { class: 'choice' + (vis === k ? ' on' : ''), onclick: () => { vis = k; draw(); } }, h('b', {}, icon(v.icon), v.label), h('span', { class: 'hint' }, v.text))));
  draw();
  const body = h('div', { class: 'col' },
    h('div', { class: 'field' }, h('label', {}, 'Project name'), name, h('span', { class: 'hint' }, 'Letters, digits, dot, dash and underscore.')),
    h('div', { class: 'field' }, h('label', {}, 'Description'), desc),
    folders.length ? h('div', { class: 'field' }, h('label', {}, 'Folder'), folder, h('span', { class: 'hint' }, 'Everyone in the folder can open the project.')) : null,
    S.mode === 'org' ? h('div', { class: 'field' }, h('label', {}, 'Who can see it'), choices) : null);
  const ok = await modal('New project', body, [
    { label: 'Cancel', value: false },
    { label: 'Create project', class: 'primary', run: async () => {
      try { made = await api('/repos', { method: 'POST', body: { name: name.value.trim(), description: desc.value.trim(), parent: folder.value, visibility: S.mode === 'org' ? vis : (folder.value ? 'inherit' : 'private') } }); return true; }
      catch (e) { toast(e.message, true); return false; }
    } },
  ]);
  if (ok) go('/p/' + ((made && made.path) || name.value.trim()));
}
