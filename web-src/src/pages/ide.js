// "Open in editor": the project as a full-screen, VS Code-style workspace. Open many files, edit them, then save one
// at a time or all together. Every edited file wears an "E" (a new one an "N"). Nothing reaches the project until a save.
import { h, icon, modal, confirmBox, toast, plural, human, debounce } from '../ui.js';
import { api, ApiError } from '../api.js';
import { createEditor } from '../editor.js';
import { conflictExt, countBlocks } from '../conflicts.js';
import { renderDiff } from './repo.js';

const enc = encodeURIComponent;
const MAX_EDIT = 2 << 20;
const IMG = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;
const dirOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const nameOf = p => p.slice(p.lastIndexOf('/') + 1);
const byName = (a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

// E = edited, N = new (not in the project yet). Anything else is what the project already holds.
const markOf = f => (f.kind !== 'text' ? '' : f.saved === null ? 'N' : f.text !== f.saved ? 'E' : '');

export async function idePage(R, q) {
  const lane = R.ref;
  const key = `pry-ide:${R.name}:${lane}`;
  let stored = null;
  try { stored = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch { /* storage blocked or damaged */ }
  const tip = await api(`/r/${R.name}/tree?ref=${enc(lane)}`);
  let treeRef = stored && Object.keys(stored.files || {}).length ? stored.treeRef : tip.commit;
  const prefs = R.meta.editor || {};

  const files = new Map();   // path -> file state
  const dirs = new Map();    // folder path ('' is the top) -> its listing, loaded when first opened
  const openDirs = new Set(['']);
  const loading = new Set();
  let tabs = [], active = '', busy = false, found = null;
  if (treeRef === tip.commit) dirs.set('', tip.items);

  // ---------- skeleton ----------
  const msg = h('input', { class: 'input ide-msg', placeholder: 'Message for this save (optional)', onkeydown: e => { if (e.key === 'Enter') saveFile(active); } });
  const saveBtn = h('button', { class: 'btn', title: 'Save this file (Ctrl+S)', onclick: () => saveFile(active) }, icon('check'), 'Save');
  const saveAllBtn = h('button', { class: 'btn primary', title: 'Save every edited file as one moment (Ctrl+Shift+S)', onclick: () => saveAll() }, icon('layers'), 'Save all');
  const treeBox = h('div', { class: 'ide-tree' });
  const changesBox = h('div', { class: 'ide-changes' });
  const find = h('input', { class: 'input', placeholder: 'Find a file…', oninput: debounce(runFind, 250) });
  const tabsBar = h('div', { class: 'ide-tabs' });
  const edits = h('div', { class: 'ide-edits' });
  const empty = h('div', { class: 'ide-empty' }, icon('code'), h('p', {}, 'Open a file from the explorer.'), h('p', { class: 'hint' }, 'Edit as many as you like. Save one with Ctrl+S, or everything with Ctrl+Shift+S.'));
  const labEl = h('span', {}), posEl = h('span', {}), eolEl = h('span', {}), diagEl = h('span', {}), stateEl = h('span', { class: 'spacer' });
  const root = h('div', { class: 'ide' },
    h('div', { class: 'ide-top' },
      h('a', { class: 'btn ghost sm', href: R.u('files'), title: 'Back to the project. Unsaved edits are kept in this tab.' }, icon('x'), 'Close editor'),
      h('b', { class: 'ide-title ellipsis' }, R.name, h('span', { class: 'muted' }, ' / '), icon('lane'), ' ', lane),
      h('span', { class: 'spacer' }), msg, saveBtn, saveAllBtn),
    h('div', { class: 'ide-body' },
      h('aside', { class: 'ide-side' },
        h('div', { class: 'ide-sh' }, h('b', {}, 'EXPLORER'), h('span', { class: 'spacer' }), h('button', { class: 'btn ghost sm', title: 'New file', onclick: newFile }, icon('plus'))),
        h('div', { class: 'ide-find' }, find), treeBox, changesBox),
      h('section', { class: 'ide-main' }, tabsBar, h('div', { class: 'ide-stage' }, edits, empty),
        h('div', { class: 'statusbar' }, labEl, posEl, eolEl, diagEl, stateEl, h('span', {}, icon('lane'), ' ', lane)))));

  // ---------- state helpers ----------
  const edited = () => [...files.values()].filter(markOf);
  const dirEdited = p => edited().some(f => f.path.startsWith(p + '/'));
  const blocked = f => f.fold && countBlocks(f.text) > countBlocks(f.saved || '');
  const wire = f => (f.eol === '\r\n' ? f.text.replace(/\n/g, '\r\n') : f.text); // line endings the file arrived with
  const unwire = (f, t) => (f.eol === '\r\n' ? t.replace(/\r\n/g, '\n') : t);

  function persistNow() {
    try {
      const out = {};
      for (const f of edited()) out[f.path] = { text: f.text, isNew: f.saved === null, baseId: f.baseId, fold: f.fold };
      Object.keys(out).length ? sessionStorage.setItem(key, JSON.stringify({ treeRef, files: out })) : sessionStorage.removeItem(key);
    } catch { /* no room or blocked: the edits are still here, just not kept across a reload */ }
  }
  const persistSoon = debounce(persistNow, 400);

  function refresh() {
    const list = edited();
    drawTree(); drawTabs(); drawChanges(list);
    const cur = files.get(active);
    saveBtn.disabled = busy || !cur || !markOf(cur);
    saveAllBtn.disabled = busy || !list.length;
    saveAllBtn.replaceChildren(icon('layers'), list.length ? `Save all (${list.length})` : 'Save all');
    stateEl.replaceChildren(list.length ? h('span', { class: 'ide-unsaved' }, plural(list.length, 'file', 'files') + ' unsaved') : '');
  }

  // ---------- explorer ----------
  async function loadDir(dir) {
    if (loading.has(dir)) return;
    const up = dirs.get(dirOf(dir));
    if (dir && up && !up.some(i => i.dir && i.name === nameOf(dir))) { dirs.set(dir, []); return; } // a folder that only exists as a new file
    loading.add(dir);
    try { dirs.set(dir, (await api(`/r/${R.name}/tree?ref=${enc(treeRef)}&path=${enc(dir)}`)).items); }
    catch { dirs.set(dir, []); } // a folder that only exists as a new file
    loading.delete(dir);
    drawTree();
  }

  function listing(dir) {
    const real = dirs.get(dir);
    if (!real) { loadDir(dir); return null; }
    const seen = new Set(real.map(i => i.name)), more = [], pre = dir ? dir + '/' : '';
    for (const f of files.values()) {
      if (f.saved !== null || f.kind !== 'text' || !f.path.startsWith(pre)) continue;
      const rel = f.path.slice(pre.length), seg = rel.split('/')[0];
      if (!seen.has(seg)) { seen.add(seg); more.push({ name: seg, dir: rel.includes('/') }); }
    }
    return [...real, ...more].sort(byName);
  }

  function rowsOf(dir, depth) {
    const items = listing(dir);
    if (!items) return [h('div', { class: 'ide-row muted', style: { paddingLeft: 10 + depth * 14 + 'px' } }, 'Loading…')];
    const out = [];
    for (const it of items) {
      const p = dir ? dir + '/' + it.name : it.name, pad = { paddingLeft: 8 + depth * 14 + 'px' };
      if (it.dir) {
        const on = openDirs.has(p), dot = dirEdited(p);
        out.push(h('div', { class: 'ide-row' + (dot ? ' ide-e' : ''), style: pad, onclick: () => { on ? openDirs.delete(p) : openDirs.add(p); drawTree(); } },
          icon(on ? 'down' : 'right', 'twisty'), icon('folder', 'ficon dir'), h('span', { class: 'ide-name ellipsis' }, it.name), dot ? h('i', { class: 'ide-dot', title: 'Has edited files' }) : null));
        if (on) out.push(...rowsOf(p, depth + 1));
      } else {
        const f = files.get(p), m = f ? markOf(f) : '';
        out.push(h('div', { class: 'ide-row' + (p === active ? ' on' : '') + (m ? ' ide-e' : ''), style: pad, title: p, onclick: () => openFile(p) },
          h('span', { class: 'twisty' }), icon('file', 'ficon'), h('span', { class: 'ide-name ellipsis' }, it.name), m ? h('b', { class: 'ide-badge', title: m === 'E' ? 'Edited, not saved' : 'New, not saved' }, m) : null));
      }
    }
    return out;
  }

  function drawTree() {
    if (found) return treeBox.replaceChildren(...(found.length ? found.map(p => h('div', { class: 'ide-row', title: p, onclick: () => openFile(p) }, h('span', { class: 'twisty' }), icon('file', 'ficon'), h('span', { class: 'ide-name ellipsis' }, p))) : [h('div', { class: 'ide-row muted' }, 'No file has that name.')]));
    treeBox.replaceChildren(...rowsOf('', 0));
  }

  async function runFind() {
    const term = find.value.trim();
    if (term.length < 2) { found = null; return drawTree(); }
    try { const r = await api(`/r/${R.name}/search?ref=${enc(treeRef)}&q=${enc(term)}`); found = r.files.map(f => f.path); }
    catch { found = []; }
    drawTree();
  }

  function drawChanges(list) {
    changesBox.replaceChildren(
      h('div', { class: 'ide-sh' }, h('b', {}, 'CHANGES'), list.length ? h('span', { class: 'count' }, list.length) : null, h('span', { class: 'spacer' }),
        list.length ? h('button', { class: 'btn ghost sm', title: 'Show what would be saved', onclick: () => showDiff(list) }, icon('diff'), 'Diff all') : null),
      ...(list.length ? list.map(f => h('div', { class: 'ide-row ide-e', title: f.path },
        h('b', { class: 'ide-badge' }, markOf(f)), h('span', { class: 'ide-name ellipsis', style: { cursor: 'pointer' }, onclick: () => activate(f.path) }, f.path),
        h('button', { class: 'btn ghost sm', title: 'Show this file’s changes', onclick: () => showDiff([f]) }, icon('diff')),
        h('button', { class: 'btn ghost sm', title: 'Save this file', onclick: () => saveFile(f.path) }, icon('check')),
        h('button', { class: 'btn ghost sm', title: f.saved === null ? 'Throw this new file away' : 'Throw these edits away', onclick: () => revert(f) }, icon('undo'))))
        : [h('div', { class: 'ide-row muted' }, 'Nothing edited yet.')]));
  }

  // ---------- tabs and files ----------
  function drawTabs() {
    tabsBar.replaceChildren(...tabs.map(p => {
      const f = files.get(p), m = f ? markOf(f) : '';
      return h('div', { class: 'ide-tab' + (p === active ? ' on' : '') + (m ? ' ide-e' : ''), title: p, onclick: () => activate(p) },
        icon('file', 'ficon'), h('span', { class: 'ellipsis' }, nameOf(p)), m ? h('b', { class: 'ide-badge' }, m) : null,
        h('button', { class: 'x', title: m ? 'Close the tab (the edits stay in the Changes list)' : 'Close', onclick: e => { e.stopPropagation(); closeTab(p); } }, '×'));
    }));
  }

  function closeTab(p) {
    const i = tabs.indexOf(p);
    tabs = tabs.filter(t => t !== p);
    if (active === p) activate(tabs[Math.min(i, tabs.length - 1)] || '');
    else refresh();
  }

  function setStatus(f) {
    labEl.textContent = f?.ed ? f.ed.label : '';
    eolEl.textContent = f?.kind === 'text' ? (f.eol === '\r\n' ? 'CRLF' : 'LF') : '';
    posEl.textContent = '';
    diagEl.replaceChildren();
    if (f?.ed) { posEl.textContent = f.pos || ''; showDiags(f.diag); }
  }

  function showDiags(c) {
    diagEl.replaceChildren();
    if (!c) return;
    if (c.error) diagEl.append(h('span', { class: 'err' }, `${plural(c.error, 'error', 'errors')}  `));
    if (c.warning) diagEl.append(h('span', { class: 'wrn' }, `${plural(c.warning, 'warning', 'warnings')}  `));
    if (c.info) diagEl.append(h('span', { class: 'inf' }, plural(c.info, 'note', 'notes')));
  }

  function activate(path) {
    active = path;
    if (path && !tabs.includes(path)) tabs.push(path);
    for (const f of files.values()) f.host.classList.toggle('hide', f.path !== path);
    empty.classList.toggle('hide', !!path);
    const f = files.get(path);
    setStatus(f);
    refresh();
    if (f?.ed) { f.ed.view.requestMeasure(); f.ed.view.focus(); }
  }

  async function fetchFile(path, ref) {
    const res = await fetch(`/api/r/${R.name}/file?ref=${enc(ref)}&path=${enc(path)}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Cannot open that file');
    const size = +res.headers.get('X-Pry-Size') || 0, ct = res.headers.get('Content-Type') || '';
    if (IMG.test(path)) return { kind: 'image', size };
    if (res.headers.get('X-Pry-Binary') === '1' || !(ct.startsWith('text/') || /\.svg$/i.test(path))) return { kind: 'binary', size };
    if (size > MAX_EDIT) return { kind: 'big', size };
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer()); } catch { return { kind: 'odd', size }; }
    const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text); // a file that is all CRLF is edited as LF and written back as CRLF
    return { kind: 'text', size, eol: crlf ? '\r\n' : '\n', text: crlf ? text.replace(/\r\n/g, '\n') : text };
  }

  function makeFile(path, o) {
    const f = { path, kind: o.kind, size: o.size || 0, eol: o.eol || '\n', saved: o.saved ?? null, text: o.text ?? '', baseId: o.baseId, fold: !!o.fold, mark: '', host: h('div', { class: 'ide-host hide' }), pos: '' };
    edits.append(f.host);
    files.set(path, f);
    if (f.kind === 'text') {
      f.ed = createEditor({ parent: f.host, doc: f.text, filename: path, wrap: !!prefs.wrap, tabSize: prefs.tabSize || 2, lint: prefs.lint !== false, lineSep: true, extensions: conflictExt(),
        onChange: v => { f.text = v; const m = markOf(f); if (m !== f.mark) { f.mark = m; refresh(); } persistSoon(); },
        onStatus: s => { f.pos = `Ln ${s.line}, Col ${s.col} · ${plural(s.lines, 'line', 'lines')}`; if (f.path === active) posEl.textContent = f.pos; },
        onDiags: c => { f.diag = c; if (f.path === active) showDiags(c); } });
      f.mark = markOf(f);
    } else {
      const url = `/api/r/${R.name}/file?ref=${enc(f.baseId)}&path=${enc(path)}`;
      const why = { image: 'An image: replace it by uploading a new one on the Files page.', binary: 'A binary file can’t be edited as text.', big: `This file is ${human(f.size)}, too large to edit in the browser.`, odd: 'This file isn’t UTF-8 text, so editing it here could damage it.' }[f.kind];
      f.host.append(h('div', { class: 'ide-note' }, f.kind === 'image' ? h('img', { src: url, alt: path }) : icon('file'), h('p', {}, why),
        h('a', { class: 'btn sm', href: R.u('blob', { path }) }, 'Open on the Files page')));
    }
    return f;
  }

  async function openFile(path) {
    if (files.has(path)) return activate(path);
    let info;
    try { info = await fetchFile(path, treeRef); } catch (e) { return toast(e.message, true); }
    makeFile(path, { ...info, saved: info.text, baseId: treeRef }); // saved = what the project holds right now
    activate(path);
  }

  async function newFile() {
    const input = h('input', { class: 'input', placeholder: 'folder/new-file.txt', value: active && dirOf(active) ? dirOf(active) + '/' : '' });
    const ok = await modal('New file', h('div', { class: 'field' }, h('label', {}, 'Path in the project'), input), [{ label: 'Cancel', value: false }, { label: 'Create', class: 'primary', value: true }]);
    if (!ok) return;
    const p = input.value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!p || p.endsWith('/') || p.split('/').some(s => !s || s === '.' || s === '..' || s === '.pry' || s === '.git')) return toast('That isn’t a usable file path', true);
    if (files.has(p)) return activate(p);
    const there = await fetch(`/api/r/${R.name}/file?ref=${enc(treeRef)}&path=${enc(p)}`, { method: 'HEAD', credentials: 'same-origin' });
    if (there.ok) { toast(p + ' already exists. Opened it.'); return openFile(p); }
    makeFile(p, { kind: 'text', text: '', saved: null, baseId: treeRef });
    for (let d = dirOf(p); d; d = dirOf(d)) openDirs.add(d);
    activate(p);
    persistNow();
  }

  async function revert(f) {
    if (!await confirmBox(f.saved === null ? 'Throw this new file away?' : 'Throw these edits away?', f.saved === null ? `${f.path} was never saved, so it will be gone.` : `${f.path} goes back to what the project holds. This can’t be undone.`, 'Throw away', true)) return;
    f.fold = false;
    if (f.saved === null) {
      tabs = tabs.filter(t => t !== f.path);
      f.ed?.destroy(); f.host.remove(); files.delete(f.path);
      if (active === f.path) return activate(tabs[tabs.length - 1] || '');
    } else f.ed.setValue(f.saved);
    refresh(); persistNow();
  }

  // ---------- diffs ----------
  async function showDiff(list) {
    try {
      const d = await api(`/r/${R.name}/diff`, { method: 'POST', body: { files: list.map(f => ({ path: f.path, old: f.saved ?? '', new: f.text, added: f.saved === null })) } });
      await modal('Unsaved changes', h('div', { class: 'ide-saved' }, d.files.length ? renderDiff(d.files) : h('p', { class: 'muted' }, 'No changes.')), [{ label: 'Close', class: 'primary', value: true }]);
    } catch (e) { toast(e.message, true); }
  }

  async function showSaved(id, n) {
    try {
      const d = await api(`/r/${R.name}/moment/${id}`);
      await modal(`Saved ${plural(n, 'file', 'files')} to ${lane}`, h('div', { class: 'ide-saved' }, h('p', { class: 'muted small', style: { margin: '0 0 12px' } }, d.moment.msg.split('\n')[0]), renderDiff(d.files)), [{ label: 'Done', class: 'primary', value: true }]);
    } catch { toast(`Saved ${plural(n, 'file', 'files')} to ${lane}`); }
  }

  // ---------- saving ----------
  const defaultMsg = list => (list.length === 1 ? `${list[0].saved === null ? 'Add' : 'Update'} ${nameOf(list[0].path)}` : list.length <= 3 ? `Update ${list.map(f => nameOf(f.path)).join(', ')}` : `Update ${list.length} files`);
  const saveFile = p => save(p ? [p] : [], false);
  const saveAll = () => save(edited().map(f => f.path), true);

  async function save(paths, all) {
    if (busy) return;
    const list = paths.map(p => files.get(p)).filter(f => f && markOf(f));
    if (!list.length) return toast(all ? 'Nothing to save' : 'This file has no changes');
    const bad = list.find(blocked);
    if (bad) { activate(bad.path); return toast(`${bad.path} still has a conflict to settle. Use the buttons above each clash first.`, true); }
    busy = true; refresh();
    try {
      const res = await api(`/r/${R.name}/commit`, { method: 'POST', body: { lane, message: msg.value.trim() || defaultMsg(list),
        changes: list.map(f => ({ path: f.path, op: 'write', content: wire(f), base: f.baseId })) } });
      treeRef = res.id;
      for (const f of list) {
        if (f.saved === null) for (let d = dirOf(f.path); ; d = dirOf(d)) { dirs.delete(d); if (!d) break; } // it exists now: list the folder again
        f.saved = f.text; f.baseId = res.id; f.fold = false; f.mark = '';
      }
      msg.value = '';
      busy = false; refresh(); persistNow();
      if (all) await showSaved(res.id, list.length); else toast(`Saved ${nameOf(list[0].path)}`);
    } catch (e) {
      busy = false;
      if (e instanceof ApiError && e.status === 409 && e.data?.stale) await foldIn(e.data); else toast(e.message, true);
      refresh();
    }
  }

  // Someone changed these files on the lane after they were opened. The server saved nothing and sent back the
  // newest version with each edit folded in; show it so the person can check it and save again.
  async function foldIn(data) {
    const rows = [];
    dirs.clear(); treeRef = data.tip;
    for (const s of data.stale) {
      const f = files.get(s.path);
      if (!f) continue;
      f.baseId = data.tip;
      f.saved = s.gone ? null : unwire(f, s.ours);
      f.fold = !s.gone;
      if (!s.gone) f.ed.setValue(unwire(f, s.merged));
      rows.push({ path: f.path, clashes: s.conflicts, gone: s.gone });
    }
    if (!rows.length) return toast(data.error, true);
    activate(rows.find(r => r.clashes)?.path || rows[0].path);
    persistNow();
    await modal('The lane moved on', h('div', { class: 'col' },
      h('p', { class: 'muted', style: { margin: 0 } }, 'Someone changed these files after you opened them, so nothing was saved. Your edits are now folded into the newest version:'),
      h('ul', { class: 'ide-folds' }, rows.map(r => h('li', {}, h('code', {}, r.path), ' ', r.gone ? 'was deleted on the lane; saving brings it back with your text.' : r.clashes ? `${plural(r.clashes, 'clash', 'clashes')} to settle with the buttons above each one.` : 'folded in cleanly. Look it over, then save again.')))),
    [{ label: 'Review', class: 'primary', value: true }]);
  }

  // ---------- start ----------
  const onKey = e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); e.shiftKey ? saveAll() : saveFile(active); } };
  const warn = e => { if (edited().length) { e.preventDefault(); e.returnValue = ''; } };
  const cleanup = () => {
    document.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', warn); window.removeEventListener('hashchange', cleanup);
    persistNow(); files.forEach(f => f.ed?.destroy()); root.remove(); document.documentElement.classList.remove('ide-open');
  };
  document.addEventListener('keydown', onKey); window.addEventListener('beforeunload', warn); window.addEventListener('hashchange', cleanup);
  document.documentElement.classList.add('ide-open');
  document.body.append(root);
  refresh();

  let restored = 0;
  for (const [path, s] of Object.entries(stored?.files || {})) {
    try {
      const was = s.isNew ? { kind: 'text', text: '', eol: '\n' } : await fetchFile(path, s.baseId);
      if (was.kind !== 'text') continue;
      makeFile(path, { ...was, saved: s.isNew ? null : was.text, text: s.text, baseId: s.baseId, fold: s.fold });
      tabs.push(path); restored++;
    } catch { toast(`Couldn’t bring back your unsaved ${path}`, true); }
  }
  if (restored) toast(`Brought back ${plural(restored, 'file', 'files')} with unsaved changes`);
  const want = q.get('open');
  if (want) await openFile(want);
  else activate(tabs[0] || '');
  refresh();
}
