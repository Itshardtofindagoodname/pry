import { h, icon, fill, push, mark, projIcon, human, ago, day, plural, modal, confirmBox, toast, copy, menu, fileIcon } from '../ui.js';
import { S, api, href, go, parseHash, has } from '../api.js';
import { brand } from '../brand.js';
import { seo } from '../seo.js';
import { createEditor, langInfo } from '../editor.js';
import { conflictExt } from '../conflicts.js';
import { renderMarkdown, scrollToId } from '../md.js';
import { visBadge, ratioOf } from './home.js';
import { settingsPage } from './settings.js';
import { threadsPage, newThreadPage, threadPage, forksPage, forkDialog } from './threads.js';
import { idePage } from './ide.js';
import { resolvePage } from './resolve.js';
import { laneInfo, deleteLane, afterDelete, allLanesPage } from './lanes.js';

const TABS = [
  ['files', 'Files', 'folder', 'files'],
  ['log', 'Timeline', 'clock', 'timeline'],
  ['lanes', 'Lanes & marks', 'lane', 'lanes'],
  ['pulls', 'Pull requests', 'pr', 'pulls'],
  ['issues', 'Issues', 'issue', 'issues'],
  ['forks', 'Forks', 'fork', 'forks'],
  ['compare', 'Compare', 'zap', null],
];
const TAB_OF = { files: 'files', blob: 'files', edit: 'files', new: 'files', search: 'files', log: 'log', moment: 'log', lanes: 'lanes', alllanes: 'lanes', compare: 'compare', settings: 'settings',
  pulls: 'pulls', pull: 'pulls', newpull: 'pulls', resolve: 'pulls', issues: 'issues', issue: 'issues', newissue: 'issues', forks: 'forks', ide: 'files' };
const canAct = () => S.mode === 'local' || !!S.user;

// ---- the batch: edits and uploads kept in this tab until they are committed together as one moment ----
const batchKey = R => 'pry-batch:' + R.name;
function getBatch(R) {
  try { const b = JSON.parse(sessionStorage.getItem(batchKey(R)) || 'null'); if (b && Array.isArray(b.files)) return b; } catch { /* storage blocked or damaged */ }
  return { lane: '', files: [] };
}
function setBatch(R, b) {
  try { b.files.length ? sessionStorage.setItem(batchKey(R), JSON.stringify(b)) : sessionStorage.removeItem(batchKey(R)); return true; }
  catch { toast('The browser has no room left for the batch. Commit what you have first.', true); return false; }
}
function addToBatch(R, entries) {
  const b = getBatch(R);
  const lane = R.ref || R.meta.defaultLane || 'main';
  if (b.files.length && b.lane !== lane) { toast(`Your batch is for lane “${b.lane}”. Commit or discard it first.`, true); return false; }
  b.lane = lane;
  for (const e of entries) b.files = [...b.files.filter(f => f.path !== e.path), e];
  return setBatch(R, b);
}
function batchBar(R) {
  const b = getBatch(R);
  if (!b.files.length) return null;
  const msg = h('input', { class: 'input grow', placeholder: `Message for these ${b.files.length} files`, value: '' });
  const drop = path => { b.files = b.files.filter(f => f.path !== path); setBatch(R, b); window.dispatchEvent(new HashChangeEvent('hashchange')); };
  return h('div', { class: 'card pad col batch' },
    h('div', { class: 'row wrap' }, icon('layers'), h('b', {}, `Batch: ${plural(b.files.length, 'file', 'files')} waiting for lane ${b.lane}`), h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost sm', onclick: async () => { if (await confirmBox('Discard the batch?', 'Nothing has been committed yet; these edits are only kept in this tab.', 'Discard', true)) { setBatch(R, { lane: '', files: [] }); window.dispatchEvent(new HashChangeEvent('hashchange')); } } }, 'Discard')),
    h('div', { class: 'row wrap', style: { gap: '6px' } }, b.files.map(f => h('span', { class: 'chip' }, h('a', { href: R.u('edit', { path: f.path }) }, f.path), h('button', { class: 'x', title: 'Remove from the batch', onclick: () => drop(f.path) }, '×')))),
    h('div', { class: 'row' }, msg, h('button', { class: 'btn primary', onclick: async () => {
      if (!msg.value.trim()) { msg.focus(); return toast('Write a short message for this moment', true); }
      try {
        await api(`/r/${R.name}/commit`, { method: 'POST', body: { lane: b.lane, message: msg.value.trim(), changes: b.files.map(f => ({ path: f.path, op: 'write', content: f.content, encoding: f.encoding })) } });
        setBatch(R, { lane: '', files: [] }); toast('Committed ' + plural(b.files.length, 'file', 'files') + ' as one moment'); location.reload();
      } catch (e) { toast(e.message, true); }
    } }, icon('check'), `Commit all to ${b.lane}`)));
}

export async function repoPage(view, name, sub, q) {
  const [info, th] = await Promise.all([api(`/r/${name}/info`), api(`/r/${name}/threads?kind=none`).catch(() => null)]);
  const card = info.card, meta = card.meta;
  brand({ css: meta.customCss, theme: meta.theme, density: meta.density });
  seo({ title: `${name} · ${S.org.name || 'Pry'}`, description: meta.description || `${name}, a project kept with Pry.`, path: S.free && meta.visibility === 'public' ? '/p/' + name : null, index: S.free && meta.visibility === 'public', image: S.free && meta.visibility === 'public' ? `/p/${name}/card.png` : null });
  const acc = card.access;
  const defLane = meta.defaultLane || 'main';
  const R = {
    name, card, meta, refs: info.refs, acc, q, fork: info.fork, counts: th?.counts, about: null,
    isAdmin: acc === 'admin', canWrite: (acc === 'write' || acc === 'admin') && !meta.archived, canEdit: (acc === 'write' || acc === 'admin') && !meta.archived && has('edit'),
    linkRef: q.get('ref') || '',
    get ref() { return this.linkRef || (this.refs.lanes[defLane] ? defLane : Object.keys(this.refs.lanes).sort()[0] || ''); },
    get isLane() { return !!this.refs.lanes[this.ref]; },
    u(s, params) { return href(`/p/${name}/${s}`, { ref: this.linkRef, ...params }); },
    refQ(extra) { return new URLSearchParams({ ...(this.linkRef ? { ref: this.linkRef } : {}), ...extra }).toString(); },
  };

  if (!card.empty && R.isLane) R.about = parseAbout(await fetchText(R, '.pryabout').catch(() => null));
  const body = h('div', { class: 'fade-in' });
  const hidden = new Set(meta.hidden || []);
  const FEATURE = { files: 'browse', log: 'browse', lanes: 'lanes', pulls: 'pulls', issues: 'issues', forks: 'forks', compare: 'compare' };
  const tabs = TABS.filter(t => has(FEATURE[t[0]])).filter(t => !t[3] || !hidden.has(t[3])).map(([id, label, ic]) => {
    const n = id === 'pulls' ? R.counts?.pr.open : id === 'issues' ? R.counts?.issue.open : 0;
    return h('a', { class: 'tab' + (TAB_OF[sub] === id ? ' on' : ''), href: R.u(id) }, icon(ic), label, n ? h('span', { class: 'count' }, n) : null);
  });
  if (R.isAdmin && has('settings')) tabs.push(h('a', { class: 'tab' + (sub === 'settings' ? ' on' : ''), href: href(`/p/${name}/settings`) }, icon('gear'), 'Settings'));

  fill(view, header(R, hidden), h('nav', { class: 'tabs' }, tabs), batchBar(R), body);
  view.querySelector('.tab.on')?.scrollIntoView({ inline: 'center', block: 'nearest' }); // on a phone the strip scrolls; show the current tab

  const pages = { files: filesPage, blob: blobPage, edit: (b, r, qq) => editPage(b, r, qq, false), new: (b, r, qq) => editPage(b, r, qq, true), log: logPage, moment: momentPage, lanes: lanesPage, alllanes: allLanesPage, compare: comparePage, search: searchPage, settings: settingsPage,
    pulls: (b, r, qq) => threadsPage(b, r, qq, 'pr'), issues: (b, r, qq) => threadsPage(b, r, qq, 'issue'), pull: threadPage, issue: threadPage,
    newpull: (b, r, qq) => newThreadPage(b, r, qq, 'pr'), newissue: (b, r, qq) => newThreadPage(b, r, qq, 'issue'), forks: forksPage, resolve: resolvePage,
    ide: (b, r, qq) => {
      if (!r.canWrite) throw new Error('You have read-only access to this project.');
      if (r.card.empty || !r.isLane) throw new Error(r.card.empty ? 'This project has nothing in it yet.' : `"${r.ref}" is not a lane, so it can't be edited. Pick a lane first.`);
      return idePage(r, qq);
    } };
  const page = pages[sub];
  if (!page) { body.append(h('div', { class: 'empty' }, h('h3', {}, 'Unknown page'))); return; }
  await page(body, R, q);
}

function header(R, hidden) {
  const m = R.meta, c = R.card;
  const ratio = ratioOf(c);
  const about = { description: R.about?.description || m.description, tech: R.about?.tech || [] };
  const tags = [...new Set([...about.tech, ...(m.topics || [])])];
  const [owner, base] = R.name.includes('/') ? R.name.split('/') : [null, R.name];
  const links = [];
  if (m.website) links.push(h('a', { class: 'plain', href: m.website, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), m.website.replace(/^https?:\/\//, '')));
  (m.links || []).forEach(l => links.push(h('a', { class: 'plain', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), l.label)));

  // One thing to do, then everything else behind a menu: the header used to show six buttons at once.
  const editing = R.canWrite && R.isLane && !R.card.empty && has('edit');
  const primary = editing
    ? h('a', { class: 'btn primary', title: 'Edit many files here, like a code editor, then save them one by one or all together', href: R.u('ide') }, icon('code'), 'Open in editor')
    : h('button', { class: 'btn primary', onclick: () => cloneDialog(R) }, icon('download'), 'Clone');
  const items = [
    editing && { label: 'Clone', icon: 'download', run: () => cloneDialog(R) },
    canAct() && has('forks') && { label: 'Fork', icon: 'fork', run: () => forkDialog(R) },
    has('archive') && { label: 'Download as .zip', icon: 'archive', run: () => { location.href = `/api/r/${R.name}/archive?${R.refQ({})}`; } },
    { label: 'Copy link', icon: 'link', run: () => copy(location.href, 'Link copied') },
  ].filter(Boolean);
  const more = h('button', { class: 'btn', title: 'More actions', 'aria-label': 'More actions', onclick: () => menu(more, items, it => it.run()) }, icon('more'));

  return h('div', {},
    h('div', { class: 'phead' },
      h('div', { class: 'pico' }, projIcon(R.name, m)),
      h('div', { class: 'ptitle' },
        h('div', { class: 'pcrumb' }, h('a', { href: '#/' }, S.org.name || 'Projects'), owner ? [h('span', {}, '/'), h('a', { href: '#/u/' + encodeURIComponent(owner) }, owner)] : null),
        h('h1', {}, base, visBadge(m.visibility),
          m.archived && h('span', { class: 'badge warn' }, icon('archive'), 'Archived, read-only'), m.license && h('span', { class: 'badge' }, m.license))),
      h('div', { class: 'pactions' }, refSelector(R), primary, more),
      about.description && h('p', { class: 'pdesc' }, about.description,
        R.canEdit && R.about ? h('button', { class: 'btn ghost sm', title: 'Edit .pryabout', style: { marginLeft: '6px' }, onclick: () => editAbout(R) }, icon('edit')) : null),
      (R.fork || tags.length || links.length || !(hidden.has('stats') || S.free)) ? h('div', { class: 'pmeta' },
        R.fork && h('span', { class: 'plain' }, icon('fork'), 'forked from ', h('a', { href: '#/p/' + R.fork.of }, R.fork.of),
          ` · ${R.fork.ahead} ahead, ${R.fork.behind} behind`, R.fork.behind && R.canWrite ? [' · ', h('a', { href: R.u('forks') }, 'sync')] : null),
        tags.map(t => h('span', { class: 'chip' }, t)),
        links,
        hidden.has('stats') || S.free ? null : [
          h('span', { class: 'plain' }, icon('file'), plural(c.files, 'file', 'files')), h('span', { class: 'plain' }, icon('clock'), plural(c.moments, 'moment', 'moments')),
          h('span', { class: 'plain' }, icon('lane'), plural(c.lanes, 'lane', 'lanes')), h('span', { class: 'plain' }, icon('zap'), human(c.stored) + ' on disk'),
          ratio ? h('span', { class: 'plain', style: { color: 'var(--ok)' } }, ratio.toFixed(1) + '× compressed') : null]) : null),
    m.banner ? h('div', { class: 'banner' }, m.banner) : null);
}

// ---- .pryabout: "key: value" lines (description, tech) kept in the project, so it travels with every push ----
function parseAbout(text) {
  if (text == null) return null;
  const a = { description: '', tech: [] };
  for (const l of text.split('\n')) {
    const m = /^(description|tech):\s*(.*)$/.exec(l);
    if (!m) continue;
    if (m[1] === 'tech') a.tech = m[2].split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
    else a.description = m[2].trim();
  }
  return a;
}

async function editAbout(R) {
  const d = h('textarea', { class: 'input', rows: 3, maxlength: 500 }, R.about.description);
  const t = h('input', { class: 'input', value: R.about.tech.join(', '), placeholder: 'go, react, docker' });
  // The .pryabout written by `pry init` is only a starting point. Let the page work it out again after the project has grown.
  const detect = h('button', { class: 'btn sm', title: 'Read the description and tech tags again from the files on this lane', onclick: async () => {
    detect.disabled = true;
    try {
      const qs = R.refQ({});
      const a = await api(`/r/${R.name}/about${qs ? '?' + qs : ''}`);
      if (a.description) d.value = a.description; // never wipe text we could not replace
      t.value = (a.tech || []).join(', ');
      toast(a.description ? 'Detected from this project - check it, then Save' : 'Tech tags detected - check them, then Save');
    } catch (e) { toast(e.message, true); }
    finally { detect.disabled = false; }
  }}, icon('zap'), 'Detect from project');
  const ok = await modal('About this project', h('div', { class: 'col' },
    h('label', {}, 'Description', d),
    h('div', { class: 'row wrap', style: { gap: '6px' } }, detect,
      h('span', { class: 'hint' }, 'Reads package.json, Cargo.toml, pyproject.toml, the README and the file types on this lane.')),
    h('label', {}, 'Tech tags (comma separated)', t),
    h('p', { class: 'hint', style: { margin: 0 } }, 'Saved as a moment in ', h('code', {}, '.pryabout'), '.')),
  [{ label: 'Cancel', value: false }, { label: 'Save', class: 'primary', value: true }]);
  if (!ok) return;
  const content = '# .pryabout - what this project is. Shown on the project page (local and deployed). Edit here or on the web.\n'
    + `description: ${d.value.replace(/\s+/g, ' ').trim()}\ntech: ${t.value.split(',').map(x => x.trim().toLowerCase()).filter(Boolean).join(', ')}\n`;
  try { await commitChanges(R, 'Update .pryabout', [{ path: '.pryabout', op: 'write', content, encoding: 'utf8' }]); toast('Saved'); location.reload(); }
  catch (e) { toast(e.message, true); }
}

const PICKER_LANES = 5; // the dropdown shows this many lanes; from this many up it also links to the page with all of them

function refSelector(R) {
  const marks = Object.keys(R.refs.marks).sort();
  const looksLikeId = /^[0-9a-f]{40,}$/.test(R.ref);
  const label = looksLikeId ? R.ref.slice(0, 8) : R.ref || 'no lane yet';
  const btn = h('button', { class: 'btn', onclick: async () => {
    let info = null;
    try { info = await laneInfo(R); } catch { /* the picker still works without it */ }
    const by = Object.fromEntries((info?.lanes || []).map(l => [l.name, l]));
    const all = Object.keys(R.refs.lanes);
    const rank = l => (l === R.ref ? 0 : by[l]?.default ? 1 : 2);
    all.sort((a, b) => rank(a) - rank(b) || (by[b]?.time || 0) - (by[a]?.time || 0) || a.localeCompare(b)); // the one you are on, the default, then the most recent
    const lanes = all.slice(0, PICKER_LANES);
    const items = lanes.map(l => ({ label: l, icon: 'lane', value: l, on: l === R.ref, tag: by[l]?.default ? 'default' : by[l]?.merged ? 'merged' : '',
      action: R.canWrite && by[l]?.canDelete ? { icon: 'trash', title: 'Delete this lane', run: async () => { if (await deleteLane(R, by[l], info.default, info.canMerge)) afterDelete(R, l); } } : null }));
    if (all.length >= PICKER_LANES) items.push({ label: `Show all lanes (${all.length})`, icon: 'layers', value: '__all', link: true });
    items.push(...marks.map(m => ({ label: m, icon: 'mark', value: m, on: m === R.ref })));
    if (!items.length) return;
    menu(btn, items, it => {
      if (it.value === '__all') return go(`/p/${R.name}/alllanes`);
      const { segs, q } = parseHash();
      const p = {}; q.forEach((v, k) => { p[k] = v; });
      p.ref = it.value === (R.meta.defaultLane || 'main') ? '' : it.value;
      delete p.line;
      go('/' + segs.join('/'), p);
    });
  } }, icon(R.refs.marks[R.ref] ? 'mark' : 'lane'), label, icon('down'));
  return btn;
}

function cloneDialog(R) {
  if (S.free) {
    const cmds = `pry connect ${location.origin}\npry clone ${location.origin}/r/${R.name}`;
    return modal('Get this project on your machine', h('div', { class: 'col' },
      h('p', { class: 'muted', style: { margin: 0 } }, 'In a terminal, in the folder where you want it (the first line is needed only once per computer):'),
      h('pre', { class: 'cmd' }, cmds),
      h('button', { class: 'btn sm', style: { alignSelf: 'flex-start' }, onclick: () => copy(cmds, 'Commands copied') }, icon('copy'), 'Copy')),
    [{ label: 'Done', class: 'primary', value: true }]);
  }
  const url = S.mode === 'org' ? `${location.origin}/r/${R.name}` : R.name;
  const cmd = `pry clone ${url}`;
  const link = S.mode === 'org' ? `pry link ${url}` : `pry link ${R.name}`;
  return modal('Get this project on your machine', h('div', { class: 'col' },
    h('p', { class: 'muted', style: { margin: 0 } }, 'In a terminal, in the folder where you want it:'),
    h('pre', { class: 'cmd' }, cmd),
    h('button', { class: 'btn sm', style: { alignSelf: 'flex-start' }, onclick: () => copy(cmd, 'Command copied') }, icon('copy'), 'Copy'),
    h('p', { class: 'hint', style: { margin: 0 } }, 'Already have the folder? Connect it instead: ', h('code', {}, link)),
    S.mode === 'org' ? h('p', { class: 'hint', style: { margin: 0 } }, 'First time on this machine? Run ', h('code', {}, `pry login ${location.origin}`), ' with your token.') : null),
  [{ label: 'Done', class: 'primary', value: true }]);
}

// ---------- files ----------
async function filesPage(box, R, q) {
  const path = q.get('path') || '';
  if (R.card.empty) return box.replaceChildren(emptyRepo(R));
  const t = await api(`/r/${R.name}/tree?${R.refQ({ path, last: 1 })}`);
  const parts = path ? path.split('/') : [];
  const crumbs = h('div', { class: 'crumbs' }, h('a', { href: R.u('files') }, R.name));
  parts.forEach((p, i) => crumbs.append(h('span', { class: 'sep' }, '/'), h('a', { href: R.u('files', { path: parts.slice(0, i + 1).join('/') }) }, p)));

  const search = h('input', { class: 'input fsearch', placeholder: 'Search files & code…', onkeydown: e => { if (e.key === 'Enter' && e.target.value.trim()) go(`/p/${R.name}/search`, { ref: R.linkRef, q: e.target.value.trim() }); } });
  const asEntries = fl => [...fl].map(f => ({ f, rel: f.webkitRelativePath || f.name }));
  const upload = h('input', { type: 'file', multiple: true, class: 'hide', onchange: e => uploadFiles(R, path, asEntries(e.target.files)) });
  const uploadDir = h('input', { type: 'file', webkitdirectory: true, class: 'hide', onchange: e => uploadFiles(R, path, asEntries(e.target.files)) });
  const editable = R.canEdit && R.isLane;
  const bar = h('div', { class: 'row wrap', style: { marginBottom: '14px' } }, crumbs, h('span', { class: 'spacer' }), search,
    editable && h('a', { class: 'btn', href: R.u('new', { path }) }, icon('plus'), 'New file'),
    editable && h('button', { class: 'btn', onclick: () => upload.click() }, icon('upload'), 'Upload'),
    editable && h('button', { class: 'btn', title: 'Upload a whole folder, keeping its structure. You can also drop files and folders anywhere on this page.', onclick: () => uploadDir.click() }, icon('folder'), 'Folder'), upload, uploadDir);

  const rows = [];
  if (path) rows.push(h('tr', { class: 'link', onclick: () => go(`/p/${R.name}/files`, { ref: R.linkRef, path: parts.slice(0, -1).join('/') }) }, h('td', { colspan: 4 }, fileIcon('', true), '..')));
  const last = t.last || {};
  t.items.forEach(it => {
    const p = path ? path + '/' + it.name : it.name;
    const lm = last[it.name];
    // The latest moment that touched this file (or, for a folder, anything inside it). The link goes to that
    // moment's changes and stops the row click, which would open the file itself.
    const moment = lm ? h('td', { class: 'moment small' },
      h('a', { href: R.u('moment', { id: lm.id }), title: lm.msg, onclick: e => e.stopPropagation() },
        icon('clock'), h('span', { class: 'msg' }, lm.msg.split('\n')[0])),
      h('span', { class: 'muted' }, ago(lm.time), lm.author ? ' · ' + lm.author : '')) : h('td', { class: 'muted small' }, '—');
    rows.push(h('tr', { class: 'link', onclick: () => go(`/p/${R.name}/${it.dir ? 'files' : 'blob'}`, { ref: R.linkRef, path: p }) },
      h('td', {}, fileIcon(it.name, it.dir), it.name), moment,
      h('td', { class: 'muted small' }, it.dir ? '' : langInfo(it.name)[0]), h('td', { class: 'muted small', style: { textAlign: 'right' } }, it.dir ? '' : human(it.size))));
  });

  const pinned = !path && (R.meta.pinned || []).length
    ? h('div', { class: 'row wrap', style: { marginBottom: '12px' } }, h('span', { class: 'small muted' }, 'Pinned'), R.meta.pinned.map(p => h('a', { class: 'chip', href: R.u('blob', { path: p }) }, icon('file'), p))) : null;

  fill(box, bar, pinned, h('div', { class: 'card', style: { overflow: 'hidden' } },
    rows.length ? h('table', { class: 'table files' }, h('tbody', {}, rows)) : h('div', { class: 'empty' }, 'This folder is empty.')));

  if (!(R.meta.hidden || []).includes('readme')) docsCard(box, R, t, !path);
  if (editable) dropZone(box, R, path);
}

// Drop files or whole folders on the page. The entries must be read before the first await: the browser empties the drop afterwards.
function dropZone(el, R, dir) {
  el.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); el.classList.add('dropping'); } });
  el.addEventListener('dragleave', e => { if (e.target === el) el.classList.remove('dropping'); });
  el.addEventListener('drop', async e => { e.preventDefault(); el.classList.remove('dropping'); uploadFiles(R, dir, await droppedEntries(e.dataTransfer)); });
}

async function droppedEntries(dt) {
  const out = [];
  const roots = [...(dt.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  const files = [...(dt.files || [])];
  const walk = async (entry, prefix) => {
    if (entry.isFile) await new Promise(res => entry.file(f => { out.push({ f, rel: prefix + f.name }); res(); }, res));
    else if (entry.isDirectory) {
      const rd = entry.createReader();
      for (;;) {
        const part = await new Promise((res, rej) => rd.readEntries(res, rej));
        if (!part.length) break;
        for (const c of part) await walk(c, prefix + entry.name + '/');
      }
    }
  };
  if (roots.length) for (const e of roots) await walk(e, '');
  else files.forEach(f => out.push({ f, rel: f.name }));
  return out;
}

// The Markdown section. At the project root: every .md file as a tab, primary file first (or only the primary file when
// the project's "Markdown files" setting is "primary"). In a sub-folder: that folder's README, as before.
function docsCard(box, R, t, atRoot) {
  let paths = t.readme ? [t.readme] : [];
  if (atRoot && R.meta.docsMode !== 'primary') paths = [...new Set([...paths, ...(t.docs || [])])];
  if (!paths.length) return;
  const cache = {};
  const body = h('div');
  const open = h('a', { class: 'btn sm ghost' }, 'Open');
  const tabs = paths.map((p, i) => h('a', { class: 'tab', href: '#', title: p, onclick: e => { e.preventDefault(); show(i); } }, icon('file'), p));
  const head = paths.length > 1
    ? h('div', { class: 'codehead', style: { padding: 0 } }, h('nav', { class: 'tabs', style: { margin: 0, border: 0, flex: 1, padding: '0 8px' } }, tabs), open)
    : h('div', { class: 'codehead' }, icon('file'), h('b', {}, paths[0].split('/').pop()), h('span', { class: 'spacer' }), open);
  let want = 0;
  const show = async i => {
    want = i;
    tabs.forEach((el, j) => el.classList.toggle('on', j === i));
    const p = paths[i];
    open.setAttribute('href', R.u('blob', { path: p }));
    if (!(p in cache)) {
      body.replaceChildren(h('div', { class: 'empty small muted' }, 'Loading…'));
      const text = await fetchText(R, p);
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      cache[p] = text == null ? h('div', { class: 'empty' }, 'Cannot load ' + p)
        : /\.(md|markdown)$/i.test(p) ? renderMarkdown(text, { repo: R.name, ref: R.linkRef, dir }) : h('pre', { class: 'md' }, text);
    }
    if (want === i) body.replaceChildren(cache[p]);
  };
  box.append(h('div', { class: 'card', style: { marginTop: '18px', overflow: 'hidden' } }, head, body));
  show(0);
}

function emptyRepo(R) {
  if (S.free) {
    return h('div', { class: 'card pad col' },
      h('h3', {}, 'This project is empty'),
      h('p', { class: 'muted', style: { margin: 0 } }, 'Push your first moment from a terminal:'),
      h('pre', { class: 'cmd' }, `pry connect ${location.origin}\ncd your-project\npry save -m "first moment"\npry push        # sends all your projects and folders`));
  }
  const url = S.mode === 'org' ? `${location.origin}/r/${R.name}` : R.name;
  const cmds = S.mode === 'org'
    ? `cd your-project\npry init ${R.name}\npry save -m "first moment"\npry push\n\n# or, if the folder already uses pry:\npry link ${url}\npry push`
    : `cd your-project\npry init ${R.name}\npry save -m "first moment"`;
  return h('div', { class: 'card pad col' },
    h('h3', {}, 'This project is empty'),
    h('p', { class: 'muted', style: { margin: 0 } }, S.mode === 'org' ? 'Push your first moment from a terminal:' : 'Everything you save locally shows up here automatically:'),
    h('pre', { class: 'cmd' }, cmds),
    R.canEdit ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'or'), h('a', { class: 'btn', href: R.u('new') }, icon('plus'), 'Create a file in the browser')) : null);
}

async function fetchText(R, path) {
  const res = await fetch(`/api/r/${R.name}/file?${R.refQ({ path })}`, { credentials: 'same-origin' });
  if (!res.ok) return null;
  return await res.text();
}

function b64(buf) {
  let s = '';
  const a = new Uint8Array(buf);
  for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
  return btoa(s);
}

async function uploadFiles(R, dir, entries) {
  if (!entries.length) return;
  const total = entries.reduce((a, x) => a + x.f.size, 0);
  if (total > 48 << 20) return toast('That is over 48 MB - use `pry push` for big uploads.', true);
  const msg = h('input', { class: 'input', value: entries.length === 1 ? `Add ${entries[0].rel}` : `Add ${entries.length} files` });
  const shown = entries.slice(0, 30).map(x => x.rel + ' (' + human(x.f.size) + ')').join(', ') + (entries.length > 30 ? `, and ${entries.length - 30} more` : '');
  const how = await modal('Upload to ' + (dir || R.name), h('div', { class: 'col' },
    h('div', { class: 'small muted' }, shown),
    h('div', { class: 'field' }, h('label', {}, 'Commit message'), msg),
    h('p', { class: 'hint', style: { margin: 0 } }, 'A file with the same name is replaced; the old one stays in history. “Add to batch” keeps these files in this tab so you can edit others and commit everything as one moment.')),
  [{ label: 'Cancel', value: false }, { label: 'Add to batch', value: 'batch' }, { label: 'Upload now', class: 'primary', value: 'now' }]);
  if (!how) return;
  try {
    const changes = [];
    for (const { f, rel } of entries) changes.push({ path: (dir ? dir + '/' : '') + rel, op: 'write', encoding: 'base64', content: b64(await f.arrayBuffer()) });
    if (how === 'batch') {
      if (addToBatch(R, changes)) { toast('Added to the batch'); window.dispatchEvent(new HashChangeEvent('hashchange')); }
      return;
    }
    await commitChanges(R, msg.value, changes);
    toast('Uploaded'); location.reload();
  } catch (e) { toast(e.message, true); }
}

async function commitChanges(R, message, changes) {
  return api(`/r/${R.name}/commit`, { method: 'POST', body: { lane: R.ref, message, changes } });
}

// ---------- blob ----------
async function blobPage(box, R, q) {
  const path = q.get('path') || '';
  const res = await fetch(`/api/r/${R.name}/file?${R.refQ({ path })}`, { credentials: 'same-origin' });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || 'Cannot open file'); }
  const size = +res.headers.get('X-Pry-Size') || 0;
  const ctype = res.headers.get('Content-Type') || '';
  const binary = res.headers.get('X-Pry-Binary') === '1';
  const [label, , kind] = langInfo(path);
  const isMd = /\.(md|markdown)$/i.test(path);
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const rawUrl = `/api/r/${R.name}/file?${R.refQ({ path })}`;

  const parts = path.split('/');
  const crumbs = h('div', { class: 'crumbs' }, h('a', { href: R.u('files') }, R.name));
  parts.forEach((p, i) => crumbs.append(h('span', { class: 'sep' }, '/'), i < parts.length - 1 ? h('a', { href: R.u('files', { path: parts.slice(0, i + 1).join('/') }) }, p) : h('span', {}, p)));

  const editable = R.canEdit && R.isLane;
  const status = h('div', { class: 'statusbar' });
  const holder = h('div', { class: 'view-host' });
  const head = h('div', { class: 'codehead' }, crumbs, h('span', { class: 'spacer' }),
    h('a', { class: 'btn sm', href: R.u('log', { path }) }, icon('clock'), 'History'),
    h('a', { class: 'btn sm', href: rawUrl, target: '_blank' }, 'Raw'),
    h('a', { class: 'btn sm', href: rawUrl + '&dl=1' }, icon('download')),
    editable && !binary && ctype.startsWith('text/') ? h('a', { class: 'btn sm primary', href: R.u('edit', { path }) }, icon('edit'), 'Edit') : null,
    editable && !binary && ctype.startsWith('text/') ? h('a', { class: 'btn sm', title: 'Open this file in the full editor with the rest of the project', href: R.u('ide', { open: path }) }, icon('code'), 'Open in editor') : null,
    editable && h('button', { class: 'btn sm', title: 'Rename or move', onclick: () => renameFile(R, path) }, 'Rename'),
    editable && h('button', { class: 'btn sm danger', onclick: () => deleteFile(R, path) }, icon('trash')));
  box.replaceChildren(h('div', { class: 'card codecard' }, head, holder, status));

  if (ctype.startsWith('image/')) {
    holder.append(h('div', { class: 'mediabox' }, h('img', { src: rawUrl, alt: path })));
    status.append(h('span', {}, ctype), h('span', {}, human(size)));
  } else if (ctype.startsWith('video/') || ctype.startsWith('audio/')) {
    holder.append(h('div', { class: 'mediabox' }, h(ctype.startsWith('video/') ? 'video' : 'audio', { src: rawUrl, controls: true })));
    status.append(h('span', {}, ctype), h('span', {}, human(size)));
  } else if (ctype === 'application/pdf') {
    holder.append(h('div', { class: 'empty' }, h('p', {}, 'PDF preview is not built in.'), h('a', { class: 'btn', href: rawUrl, target: '_blank' }, 'Open PDF')));
  } else if (binary) {
    holder.append(h('div', { class: 'empty' }, h('h3', {}, 'Binary file'), h('p', {}, `${human(size)} - nothing to preview, but it is stored (and compressed) like everything else.`), h('a', { class: 'btn primary', href: rawUrl + '&dl=1' }, icon('download'), 'Download')));
  } else if (size > 2 << 20) {
    holder.append(h('div', { class: 'empty' }, h('h3', {}, 'Large file'), h('p', {}, `${human(size)} is too big to render here.`), h('a', { class: 'btn primary', href: rawUrl + '&dl=1' }, icon('download'), 'Download')));
  } else {
    const text = await res.text();
    const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    status.append(h('span', {}, label), h('span', {}, plural(lines, 'line', 'lines')), h('span', {}, human(size)));
    const diag = h('span', {});
    status.append(diag);
    const drawMd = () => {
      holder.replaceChildren(renderMarkdown(text, { repo: R.name, ref: R.linkRef, dir }));
      if (q.get('frag')) setTimeout(() => scrollToId(holder, q.get('frag')), 50); // arrived from a `file.md#heading` link
    };
    const drawCode = () => {
      holder.replaceChildren();
      const ed = createEditor({ parent: holder, doc: text, filename: path, readOnly: true, wrap: R.meta.editor?.wrap, tabSize: R.meta.editor?.tabSize, lint: R.meta.editor?.lint !== false, onDiags: c => showDiags(diag, c) });
      const line = +q.get('line');
      if (line) setTimeout(() => ed.goto(line), 50);
    };
    let redraw = isMd ? drawMd : drawCode, blameOn = false;
    const blameBtn = h('button', { class: 'btn sm', title: 'Who last changed each line', onclick: async () => {
      blameOn = !blameOn; blameBtn.textContent = blameOn ? 'Code' : 'Blame';
      if (!blameOn) return redraw();
      try { holder.replaceChildren(await blameView(R, path, text)); }
      catch (e) { toast(e.message, true); blameOn = false; blameBtn.textContent = 'Blame'; }
    } }, 'Blame');
    if (has('blame')) head.insertBefore(blameBtn, head.children[1]);
    if (isMd) {
      let rendered = true;
      const toggle = h('button', { class: 'btn sm', onclick: () => { rendered = !rendered; toggle.textContent = rendered ? 'Source' : 'Preview'; redraw = rendered ? drawMd : drawCode; blameOn = false; blameBtn.textContent = 'Blame'; redraw(); } }, 'Source');
      head.insertBefore(toggle, head.children[1]);
    }
    redraw();
  }
}

async function blameView(R, path, text) {
  const d = await api(`/r/${R.name}/blame?${R.refQ({ path })}`);
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  let prev = -1;
  const rows = d.lines.map((ci, i) => {
    const c = d.commits[ci], first = ci !== prev;
    prev = ci;
    return h('tr', { class: first ? 'grp' : '' },
      h('td', { title: c.msg }, first ? [h('a', { class: 'sha', href: R.u('moment', { id: c.id }) }, c.id.slice(0, 8)), ' ', h('span', { class: 'muted' }, c.author + ' · ' + ago(c.time) + ' · ' + c.msg.split('\n')[0])] : null),
      h('td', { class: 'muted', style: { textAlign: 'right' } }, i + 1),
      h('td', {}, h('code', { style: { whiteSpace: 'pre' } }, lines[i] ?? '')));
  });
  return h('div', { style: { overflow: 'auto', maxHeight: '72vh' } }, h('table', { class: 'table blame' }, h('tbody', {}, rows)));
}

function showDiags(el, c) {
  el.replaceChildren();
  if (!c.error && !c.warning && !c.info) { el.append(h('span', { class: 'good' }, '✓ no problems found')); return; }
  if (c.error) el.append(h('span', { class: 'err' }, `${c.error} error${c.error > 1 ? 's' : ''}  `));
  if (c.warning) el.append(h('span', { class: 'wrn' }, `${c.warning} warning${c.warning > 1 ? 's' : ''}  `));
  if (c.info) el.append(h('span', { class: 'inf' }, `${c.info} note${c.info > 1 ? 's' : ''}`));
}

async function renameFile(R, path) {
  const to = h('input', { class: 'input', value: path });
  const msg = h('input', { class: 'input', value: 'Move ' + path.split('/').pop() });
  const ok = await modal('Rename or move', h('div', { class: 'col' },
    h('div', { class: 'field' }, h('label', {}, 'New path'), to), h('div', { class: 'field' }, h('label', {}, 'Commit message'), msg)),
  [{ label: 'Cancel', value: false }, { label: 'Move', class: 'primary', value: true }]);
  if (!ok || to.value === path) return;
  try { await commitChanges(R, msg.value, [{ op: 'rename', from: path, path: to.value }]); go(`/p/${R.name}/blob`, { ref: R.linkRef, path: to.value.replace(/^\/+/, '') }); toast('Moved'); }
  catch (e) { toast(e.message, true); }
}

async function deleteFile(R, path) {
  if (!await confirmBox('Delete ' + path.split('/').pop() + '?', 'This makes a new moment without the file. The old moment keeps it - nothing is lost.', 'Delete file', true)) return;
  try { await commitChanges(R, 'Delete ' + path, [{ op: 'delete', path }]); toast('Deleted'); go(`/p/${R.name}/files`, { ref: R.linkRef, path: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '' }); }
  catch (e) { toast(e.message, true); }
}

// ---------- edit / new ----------
async function editPage(box, R, q, isNew) {
  if (!R.canWrite) throw new Error('You have read-only access to this project.');
  if (!R.isLane && !(isNew && R.card.empty)) throw new Error(`"${R.ref}" is not a lane, so it can't be edited. Pick a lane first.`);
  const dir = q.get('path') || '';
  let path = isNew ? '' : dir;
  let text = '';
  if (!isNew) {
    const inBatch = getBatch(R).files.find(f => f.path === path && f.encoding !== 'base64'); // the batch's version wins: it is the newest
    text = inBatch ? inBatch.content : await fetchText(R, path);
    if (text == null) throw new Error('Cannot open that file');
  }
  const prefs = R.meta.editor || {};
  let dirty = false, wrap = !!prefs.wrap;
  const name = isNew ? h('input', { class: 'input', placeholder: 'path/to/new-file.txt', value: dir ? dir + '/' : '', style: { maxWidth: '420px' }, oninput: () => { dirty = true; relabel(); } }) : h('b', {}, path);
  const msg = h('input', { class: 'input grow', placeholder: isNew ? 'Add new file' : 'Update ' + path.split('/').pop() });
  const lab = h('span', { class: 'badge' }, 'Plain text');
  const diagEl = h('span', {}), posEl = h('span', {});
  const host = h('div', { class: 'editor-host' });
  const commitBtn = h('button', { class: 'btn primary', onclick: commit }, icon('check'), `Commit to ${R.ref || 'main'}`);
  const batchBtn = h('button', { class: 'btn', title: 'Keep this edit and change other files too, then commit them together as one moment', onclick: toBatch }, icon('layers'), 'Add to batch');
  function toBatch() {
    const p = (isNew ? name.value : path).trim().replace(/^\/+/, '');
    if (!p) return toast('Give the file a name first', true);
    if (!addToBatch(R, [{ path: p, op: 'write', content: ed.getValue() }])) return;
    dirty = false; toast('Added to the batch'); go(`/p/${R.name}/files`, { ref: R.linkRef, path: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '' });
  }
  const status = h('div', { class: 'statusbar' }, lab, posEl, diagEl);
  let ed;
  function relabel() { if (isNew && ed) lab.textContent = ed.setFilename(name.value.trim()); }
  async function commit() {
    const p = (isNew ? name.value : path).trim().replace(/^\/+/, '');
    if (!p) return toast('Give the file a name first', true);
    if (!msg.value.trim()) { msg.focus(); return toast('Write a short message about this change', true); }
    commitBtn.disabled = true;
    try {
      await api(`/r/${R.name}/commit`, { method: 'POST', body: { lane: R.ref || R.meta.defaultLane || 'main', message: msg.value.trim(), changes: [{ path: p, op: 'write', content: ed.getValue() }] } });
      dirty = false; toast('Committed'); go(`/p/${R.name}/blob`, { ref: R.linkRef, path: p });
    } catch (e) { toast(e.message, true); commitBtn.disabled = false; }
  }
  const wrapBtn = h('button', { class: 'btn sm ghost', onclick: () => { wrap = !wrap; ed.setWrap(wrap); wrapBtn.textContent = wrap ? 'Wrap: on' : 'Wrap: off'; } }, wrap ? 'Wrap: on' : 'Wrap: off');
  box.replaceChildren(h('div', { class: 'card codecard' },
    h('div', { class: 'codehead' }, icon('edit'), name, lab, h('span', { class: 'spacer' }), wrapBtn,
      h('a', { class: 'btn sm', href: isNew ? R.u('files', { path: dir }) : R.u('blob', { path }) }, 'Cancel')),
    host, status,
    h('div', { class: 'commitbar' }, msg, batchBtn, commitBtn)));
  ed = createEditor({ parent: host, doc: text, filename: isNew ? '' : path, wrap, tabSize: prefs.tabSize || 2, lint: prefs.lint !== false, extensions: conflictExt(),
    onChange: () => { dirty = true; }, onStatus: s => { posEl.textContent = `Ln ${s.line}, Col ${s.col} · ${plural(s.lines, 'line', 'lines')}`; }, onDiags: c => showDiags(diagEl, c) });
  lab.textContent = ed.label;
  const keys = e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); msg.value.trim() ? commit() : msg.focus(); } };
  const warn = e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
  document.addEventListener('keydown', keys); window.addEventListener('beforeunload', warn);
  const cleanup = () => { document.removeEventListener('keydown', keys); window.removeEventListener('beforeunload', warn); window.removeEventListener('hashchange', cleanup); };
  window.addEventListener('hashchange', cleanup);
  if (isNew) name.focus(); else ed.view.focus();
}

// ---------- timeline ----------
async function logPage(box, R, q) {
  const path = q.get('path') || '';
  if (R.card.empty) return box.replaceChildren(emptyRepo(R));
  const list = h('div', {});
  let skip = 0, lastDay = '';
  const more = h('button', { class: 'btn', style: { margin: '18px auto 0', display: 'none' }, onclick: load }, 'Load more');
  fill(box,
    path ? h('div', { class: 'row', style: { marginBottom: '8px' } }, icon('file'), h('b', {}, 'History of ' + path), h('a', { class: 'btn sm ghost', href: R.u('log') }, icon('x'), 'clear'), h('a', { class: 'btn sm', href: R.u('blob', { path }) }, 'View file')) : null,
    list, h('div', { class: 'row', style: { justifyContent: 'center' } }, more));
  async function load() {
    const r = await api(`/r/${R.name}/log?${R.refQ({ path, skip, limit: 40 })}`);
    r.items.forEach(m => {
      const d = day(m.time);
      if (d !== lastDay) { lastDay = d; list.append(h('div', { class: 'dayhead' }, d)); }
      list.append(h('div', { class: 'card li', style: { marginBottom: '8px' } },
        h('span', { class: 'dot' }),
        h('a', { class: 'grow', style: { color: 'var(--text)' }, href: R.u('moment', { id: m.id }) },
          h('div', { style: { fontWeight: 600 } }, m.msg.split('\n')[0], m.parents.length > 1 ? h('span', { class: 'chip plain', style: { marginLeft: '8px' } }, icon('lane'), 'join') : null),
          h('div', { class: 'small muted' }, m.author + ' · ' + ago(m.time))),
        h('button', { class: 'sha', title: 'Copy full id', onclick: () => copy(m.id, 'Moment id copied') }, m.id.slice(0, 8)),
        h('a', { class: 'btn sm ghost', href: href(`/p/${R.name}/files`, { ref: m.id }), title: 'Browse the project as it was' }, icon('folder'))));
    });
    skip += r.items.length;
    more.style.display = r.items.length >= 40 ? '' : 'none';
    if (!r.items.length && skip === 0) list.append(h('div', { class: 'empty' }, 'Nothing here yet.'));
  }
  await load();
}

// ---------- moment (one commit) ----------
export function renderDiff(files) {
  return files.map(f => {
    const body = h('div', {});
    let open = true;
    const caret = icon('down');
    const head = h('div', { class: 'fhead', onclick: () => { open = !open; body.classList.toggle('hide', !open); caret.replaceChildren(icon(open ? 'down' : 'right').firstChild); } },
      caret, h('b', { class: 'mono grow ellipsis' }, f.path), h('span', { class: 'badge' }, f.kind), h('span', { class: 'pm' }, h('span', { class: 'p' }, '+' + f.add), ' ', h('span', { class: 'm' }, '-' + f.del)));
    if (f.binary) body.append(h('div', { class: 'empty small' }, 'Binary file changed'));
    else if (f.tooBig) body.append(h('div', { class: 'empty small' }, 'Too large to diff here'));
    const diff = h('div', { class: 'diff' });
    f.hunks?.forEach(hk => {
      diff.append(h('div', { class: 'hunk' }, `@@ -${hk.os},${hk.ol} +${hk.ns},${hk.nl} @@`));
      let o = hk.os, n = hk.ns;
      hk.lines.forEach(l => {
        const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : '';
        diff.append(h('div', { class: 'ln ' + cls }, h('span', {}, l.t === '+' ? '' : o), h('span', {}, l.t === '-' ? '' : n), h('code', {}, l.s)));
        if (l.t !== '+') o++;
        if (l.t !== '-') n++;
      });
    });
    if (f.hunks?.length) body.append(diff);
    return h('div', { class: 'card', style: { overflow: 'hidden', marginBottom: '14px' } }, head, body);
  });
}

async function momentPage(box, R, q) {
  const id = q.get('id');
  const d = await api(`/r/${R.name}/moment/${id}`);
  const m = d.moment;
  const where = h('div', { class: 'row wrap small muted' });
  const actions = h('div', { class: 'row wrap' },
    h('a', { class: 'btn', href: href(`/p/${R.name}/files`, { ref: m.id }) }, icon('folder'), 'Browse files here'),
    R.canEdit && h('button', { class: 'btn', onclick: () => newRef(R, 'lane.create', m.id, 'New lane from this moment', 'lane name') }, icon('lane'), 'Start a lane here'),
    R.canEdit && h('button', { class: 'btn', onclick: () => newRef(R, 'mark.create', m.id, 'Mark this moment', 'e.g. v1.0') }, icon('mark'), 'Mark'));
  box.replaceChildren(
    h('div', { class: 'card pad col', style: { marginBottom: '16px' } },
      h('h2', {}, m.msg.split('\n')[0]),
      m.msg.includes('\n') ? h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font)' } }, m.msg.split('\n').slice(1).join('\n').trim()) : null,
      h('div', { class: 'row wrap small muted' }, h('span', {}, m.author), '·', h('span', {}, new Date(m.time * 1000).toLocaleString()), '·',
        h('button', { class: 'sha', onclick: () => copy(m.id, 'Moment id copied') }, m.id.slice(0, 12)),
        m.parents.map(p => h('span', {}, 'parent ', h('a', { href: R.u('moment', { id: p }) }, p.slice(0, 8))))),
      actions, where),
    h('div', { class: 'row small muted', style: { margin: '0 4px 10px' } }, plural(d.changed, 'file', 'files') + ' changed' + (d.truncated ? ' (showing the first 300)' : '')),
    ...renderDiff(d.files));
  // which lanes and marks already have this moment, without a trip to the command line
  api(`/r/${R.name}/contains?id=${encodeURIComponent(m.id)}`).then(c => {
    const names = (list, ic) => list.map(n => h('a', { class: 'chip', href: href(`/p/${R.name}/files`, { ref: n }) }, icon(ic), n));
    where.replaceChildren(h('span', {}, 'Contained in'), ...(c.lanes.length || c.marks.length ? [...names(c.lanes, 'lane'), ...names(c.marks, 'mark')] : [h('span', {}, 'no lane or mark yet')]));
  }).catch(() => where.remove());
}

async function newRef(R, op, from, title, ph) {
  const name = h('input', { class: 'input', placeholder: ph });
  const ok = await modal(title, h('div', { class: 'field' }, h('label', {}, 'Name'), name), [{ label: 'Cancel', value: false }, { label: 'Create', class: 'primary', value: true }]);
  if (!ok) return;
  try { await api(`/r/${R.name}/refs/edit`, { method: 'POST', body: { op, name: name.value.trim(), from } }); toast('Created'); location.hash = R.u('lanes'); location.reload(); }
  catch (e) { toast(e.message, true); }
}

// ---------- lanes & marks ----------
async function lanesPage(box, R) {
  const def = R.meta.defaultLane || 'main';
  const lanes = Object.entries(R.refs.lanes).sort(([a], [b]) => a.localeCompare(b));
  const marks = Object.entries(R.refs.marks).sort(([a], [b]) => a.localeCompare(b));
  const info = {};
  const li = {};
  try { const d = await laneInfo(R, true); d.lanes.forEach(l => { li[l.name] = l; }); li.__def = d; } catch { /* the page still lists the lanes */ }
  await Promise.all([...lanes, ...marks].map(async ([n, id]) => { try { info[id] = (await api(`/r/${R.name}/log?ref=${encodeURIComponent(id)}&limit=1`)).items[0]; } catch { /* skip */ } }));
  const row = (n, id, isLane) => {
    const i = info[id];
    return h('tr', {},
      h('td', {}, icon(isLane ? 'lane' : 'mark', 'ficon'), h('a', { href: href(`/p/${R.name}/files`, { ref: n === def && isLane ? '' : n }) }, n), n === def && isLane ? h('span', { class: 'chip', style: { marginLeft: '8px' } }, 'default') : null),
      h('td', { class: 'muted small ellipsis', style: { maxWidth: '360px' } }, i ? i.msg.split('\n')[0] : ''),
      h('td', { class: 'muted small' }, i ? ago(i.time) : ''),
      h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
        isLane && n !== def && canAct() && !R.meta.archived ? h('a', { class: 'btn sm', title: 'Propose this lane for merging into ' + def, href: R.u('newpull', { head: n }) }, icon('pr'), 'Pull request') : null, ' ',
        isLane && n !== def ? h('a', { class: 'btn sm', href: href(`/p/${R.name}/compare`, { a: def, b: n }) }, 'Compare') : null, ' ',
        R.isAdmin && isLane && n !== def ? h('button', { class: 'btn sm', onclick: () => refOp(R, 'lane.default', n, `Make "${n}" the default lane?`) }, 'Make default') : null, ' ',
        isLane && li[n]?.canDelete ? h('button', { class: 'btn sm danger', title: 'Delete this lane', onclick: async () => { if (await deleteLane(R, li[n], def, li.__def?.canMerge)) afterDelete(R, n); } }, icon('trash')) : null,
        !isLane && R.isAdmin && !R.meta.archived ? h('button', { class: 'btn sm danger', title: 'Delete this mark', onclick: () => refOp(R, 'mark.delete', n, `Remove mark "${n}"? The moments stay in history.`, true) }, icon('trash')) : null));
  };
  const table = (rows) => h('div', { class: 'card', style: { overflow: 'hidden' } }, h('table', { class: 'table lm' }, h('tbody', {}, rows)));
  box.replaceChildren(
    h('div', { class: 'row', style: { marginBottom: '10px' } }, h('h3', {}, 'Lanes'), h('span', { class: 'spacer' }), lanes.length > 1 ? h('a', { class: 'btn', href: R.u('alllanes') }, icon('layers'), 'Manage all lanes') : null, R.canWrite && h('button', { class: 'btn', onclick: () => newRef(R, 'lane.create', def, 'New lane', 'lane name') }, icon('plus'), 'New lane')),
    lanes.length ? table(lanes.map(([n, id]) => row(n, id, true))) : h('div', { class: 'empty card' }, 'No lanes yet.'),
    h('div', { class: 'row', style: { margin: '26px 0 10px' } }, h('h3', {}, 'Marks'), h('span', { class: 'muted small' }, 'permanent names for moments - releases, milestones'), h('span', { class: 'spacer' }),
      R.canEdit && h('button', { class: 'btn', onclick: () => newRef(R, 'mark.create', def, 'New mark on the latest moment', 'e.g. v1.0') }, icon('plus'), 'New mark')),
    marks.length ? table(marks.map(([n, id]) => row(n, id, false))) : h('div', { class: 'empty card' }, h('span', {}, 'No marks yet. In a terminal: '), h('code', {}, 'pry mark v1.0')));
}

async function refOp(R, op, name, text, danger) {
  if (!await confirmBox('Are you sure?', text, 'Yes', danger)) return;
  try { await api(`/r/${R.name}/refs/edit`, { method: 'POST', body: { op, name } }); toast('Done'); location.reload(); }
  catch (e) { toast(e.message, true); }
}

// ---------- compare ----------
async function comparePage(box, R, q) {
  const names = [...Object.keys(R.refs.lanes), ...Object.keys(R.refs.marks)];
  const def = R.meta.defaultLane || 'main';
  const a = q.get('a') || def, b = q.get('b') || names.find(n => n !== a) || a;
  // any lane, mark or moment id: type it, or pick from the list
  const dl = h('datalist', { id: 'refnames' }, names.map(n => h('option', { value: n })));
  const sel = (id, v) => h('input', { class: 'input', id, list: 'refnames', value: v, style: { width: '210px' }, placeholder: 'lane, mark or moment id', onchange: apply });
  const sa = sel('ca', a), sb = sel('cb', b);
  function apply() { go(`/p/${R.name}/compare`, { a: sa.value, b: sb.value }); }
  const out = h('div', {});
  box.replaceChildren(h('div', { class: 'row wrap', style: { marginBottom: '16px' } }, dl, h('span', { class: 'muted' }, 'What does'), sb, h('span', { class: 'muted' }, 'have that'), sa, h('span', { class: 'muted' }, 'doesn’t?')), out);
  if (!names.length) return out.append(h('div', { class: 'empty' }, 'Nothing to compare yet.'));
  const d = await api(`/r/${R.name}/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
  push(out,
    h('div', { class: 'card', style: { marginBottom: '16px', overflow: 'hidden' } },
      h('div', { class: 'codehead' }, icon('clock'), h('b', {}, plural(d.moments?.length || 0, 'moment', 'moments')), h('span', { class: 'muted' }, `in ${b} but not in ${a}`), d.behind ? h('span', { class: 'muted' }, `· and ${a} has ${plural(d.behind, 'moment', 'moments')} that ${b} lacks`) : null),
      (d.moments || []).slice(0, 30).map(m => h('a', { class: 'li', style: { color: 'var(--text)' }, href: R.u('moment', { id: m.id }) }, h('span', { class: 'dot' }), h('span', { class: 'grow' }, m.msg.split('\n')[0]), h('span', { class: 'small muted' }, m.author + ' · ' + ago(m.time)), h('span', { class: 'sha' }, m.id.slice(0, 8))))),
    d.files.length ? renderDiff(d.files) : h('div', { class: 'empty card' }, 'The two are identical.'));
}

// ---------- search ----------
async function searchPage(box, R, q) {
  const term = q.get('q') || '';
  const input = h('input', { class: 'input', value: term, placeholder: 'Search file names and code…', onkeydown: e => { if (e.key === 'Enter') go(`/p/${R.name}/search`, { ref: R.linkRef, q: e.target.value.trim() }); } });
  box.replaceChildren(h('div', { class: 'row', style: { marginBottom: '16px' } }, input, h('button', { class: 'btn primary', onclick: () => go(`/p/${R.name}/search`, { ref: R.linkRef, q: input.value.trim() }) }, icon('search'), 'Search')));
  if (term.length < 2) return box.append(h('div', { class: 'empty' }, 'Type at least two characters.'));
  const r = await api(`/r/${R.name}/search?${R.refQ({ q: term })}`);
  const mark = (s) => { const i = s.toLowerCase().indexOf(term.toLowerCase()); return i < 0 ? s : [s.slice(0, i), h('mark', {}, s.slice(i, i + term.length)), s.slice(i + term.length)]; };
  push(box,
    r.files.length ? h('div', { class: 'card', style: { overflow: 'hidden', marginBottom: '16px' } }, h('div', { class: 'codehead' }, h('b', {}, 'Files')),
      r.files.map(f => h('a', { class: 'li', href: R.u('blob', { path: f.path }), style: { color: 'var(--text)' } }, icon('file', 'ficon'), mark(f.path)))) : null,
    r.lines.length ? h('div', { class: 'card', style: { overflow: 'hidden' } }, h('div', { class: 'codehead' }, h('b', {}, 'Code'), h('span', { class: 'muted small' }, plural(r.lines.length, 'match', 'matches'))),
      r.lines.map(l => h('a', { class: 'li', href: R.u('blob', { path: l.path, line: l.line }), style: { color: 'var(--text)', display: 'block' } },
        h('div', { class: 'small muted' }, l.path + ':' + l.line), h('code', {}, mark(l.text))))) : null,
    !r.files.length && !r.lines.length ? h('div', { class: 'empty' }, `No results for “${term}”.`) : null);
}
