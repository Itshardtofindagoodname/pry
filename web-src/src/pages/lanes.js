// Lanes: one-click delete, and the "all lanes" page where many lanes are merged and/or deleted together.
import { h, icon, fill, modal, confirmBox, toast, plural, ago } from '../ui.js';
import { api, go } from '../api.js';

let cache = null;
/** Every lane with how far it is from the default lane (merged, ahead, behind, open pull request, who may delete it). */
export async function laneInfo(R, fresh) {
  if (!fresh && cache && cache.name === R.name && Date.now() - cache.at < 15000) return cache.data;
  const data = await api(`/r/${R.name}/lanes`);
  cache = { name: R.name, at: Date.now(), data };
  return data;
}
const redraw = () => { cache = null; window.dispatchEvent(new HashChangeEvent('hashchange')); };

/** Delete one lane: say what would be lost, and offer to merge it first. */
export async function deleteLane(R, li, def, canMerge) {
  const lost = li.ahead > 0;
  const body = h('div', { class: 'col', style: { gap: '10px' } },
    lost
      ? h('p', { style: { margin: 0 } }, `${plural(li.ahead, 'moment', 'moments')} on this lane exist nowhere else. They stay in the project's history until the next squeeze, then they are gone for good, unless a mark or pull request holds them.`)
      : h('p', { class: 'muted', style: { margin: 0 } }, `Everything on this lane is already in ${def}, so nothing is lost.`),
    li.pr ? h('p', { class: 'hint', style: { margin: 0 } }, `Pull request #${li.pr} proposes this lane. It stays open and keeps its moments.`) : null);
  const actions = [{ label: 'Cancel', value: false }];
  if (lost && canMerge) actions.push({ label: `Merge into ${def}, then delete`, value: 'merge' });
  if (li.canDelete) actions.push({ label: 'Delete lane', class: 'danger solid', value: 'delete' });
  const pick = await modal(`Delete the lane “${li.name}”?`, body, actions);
  if (!pick) return false;
  try {
    if (pick === 'delete') await api(`/r/${R.name}/refs/edit`, { method: 'POST', body: { op: 'lane.delete', name: li.name } });
    else {
      const r = (await api(`/r/${R.name}/lanes`, { method: 'POST', body: { op: 'merge', lanes: [li.name], deleteAfter: true } })).results[0];
      if (r.status === 'conflict') { toast(`${li.name} clashes with ${def} in ${r.files.join(', ')}. Nothing was changed.`, true); return false; }
      if (!r.deleted) { toast(r.detail || 'The lane was merged but not deleted', true); return true; }
    }
    toast(`Deleted ${li.name}`);
    return true;
  } catch (e) { toast(e.message, true); return false; }
}

/** After a delete: leave the page of the lane that is gone, or just refresh. */
export function afterDelete(R, lane) {
  if ((R.ref === lane) && R.linkRef) go(`/p/${R.name}/files`);
  else redraw();
}

const WORDS = {
  merged: 'Merged', already: 'Already merged', deleted: 'Deleted', conflict: 'Clashes', kept: 'Kept', denied: 'Not allowed', missing: 'Not found', error: 'Failed',
};

export async function allLanesPage(box, R) {
  let data = await laneInfo(R, true);
  const sel = new Set();
  let filter = '', sortBy = 'recent', into = data.default, how = 'join', deleteAfter = false, results = null, busy = false;
  const out = h('div', {}), bar = h('div', {}), resultsBox = h('div', {});
  const count = h('span', { class: 'muted' });

  const visible = () => {
    const f = filter.trim().toLowerCase();
    const list = data.lanes.filter(l => !f || l.name.toLowerCase().includes(f) || (l.msg || '').toLowerCase().includes(f) || (l.author || '').toLowerCase().includes(f));
    const cmp = { recent: (a, b) => b.time - a.time, name: (a, b) => a.name.localeCompare(b.name), ahead: (a, b) => b.ahead - a.ahead || b.time - a.time }[sortBy];
    return list.sort((a, b) => (a.default !== b.default ? (a.default ? -1 : 1) : cmp(a, b)));
  };
  const pickable = l => !l.default && l.name !== into;
  const toggle = (name, on) => { on ? sel.add(name) : sel.delete(name); drawBar(); drawTable(); };

  function drawBar() {
    const n = sel.size, names = [...sel];
    const delOk = names.filter(x => data.lanes.find(l => l.name === x)?.canDelete).length;
    const select = (value, list, onchange) => h('select', { class: 'input', style: { width: 'auto', padding: '5px 8px' }, onchange: e => onchange(e.target.value) }, list.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
    bar.replaceChildren(h('div', { class: 'card pad col lanebar' + (n ? ' on' : '') },
      n ? h('div', { class: 'row wrap' },
        h('b', {}, plural(n, 'lane', 'lanes') + ' selected'),
        h('button', { class: 'btn ghost sm', onclick: () => { sel.clear(); drawBar(); drawTable(); } }, 'Clear'), h('span', { class: 'spacer' }),
        data.canMerge ? [
          h('span', { class: 'muted' }, 'Merge into'), select(into, data.lanes.map(l => [l.name, l.name]), v => { into = v; sel.delete(v); drawBar(); drawTable(); }),
          select(how, [['join', 'Join'], ['squash', 'Squash'], ['rebase', 'Straight line']], v => { how = v; }),
          h('label', { class: 'row small', style: { gap: '6px', cursor: 'pointer' }, title: 'Delete each lane that merged cleanly. A lane that clashes is left alone.' },
            h('input', { type: 'checkbox', checked: deleteAfter, onchange: e => { deleteAfter = e.target.checked; } }), 'Delete after merging'),
          h('button', { class: 'btn primary', disabled: busy, onclick: () => run('merge') }, icon('merge'), 'Merge ' + n),
        ] : null,
        delOk ? h('button', { class: 'btn danger', disabled: busy, title: delOk < n ? `${n - delOk} of them can't be deleted by you` : '', onclick: () => run('delete') }, icon('trash'), 'Delete ' + (delOk < n ? `${delOk} of ${n}` : n)) : null)
        : h('div', { class: 'muted small' }, 'Tick lanes to merge or delete several at once.')));
  }

  async function run(op) {
    const names = [...sel];
    if (op === 'delete') {
      const lost = names.map(x => data.lanes.find(l => l.name === x)).filter(l => l && l.ahead > 0);
      const text = lost.length
        ? `${plural(lost.length, 'of these lanes has', 'of these lanes have')} moments that exist nowhere else (${lost.slice(0, 4).map(l => l.name).join(', ')}${lost.length > 4 ? '…' : ''}). They stay in history until the next squeeze, then they are gone for good.`
        : `Everything on ${names.length === 1 ? 'this lane is' : 'these lanes is'} already in ${data.default}, so nothing is lost.`;
      if (!await confirmBox(`Delete ${plural(names.length, 'lane', 'lanes')}?`, text, 'Delete', true)) return;
    }
    busy = true; drawBar();
    try {
      const r = await api(`/r/${R.name}/lanes`, { method: 'POST', body: { op, lanes: names, into, how, deleteAfter } });
      results = r.results;
      data = await laneInfo(R, true);
      names.forEach(x => { const row = results.find(y => y.lane === x); if (row && (row.deleted || row.status === 'deleted' || row.status === 'missing')) sel.delete(x); else if (row && (row.status === 'merged' || row.status === 'already')) sel.delete(x); });
    } catch (e) { toast(e.message, true); }
    busy = false; drawAll();
  }

  function drawResults() {
    if (!results) return resultsBox.replaceChildren();
    const good = results.filter(r => r.status === 'merged' || r.status === 'already' || r.status === 'deleted').length;
    resultsBox.replaceChildren(h('div', { class: 'card', style: { overflow: 'hidden', marginBottom: '16px' } },
      h('div', { class: 'codehead' }, icon(good === results.length ? 'check' : 'zap'), h('b', {}, `${good} of ${results.length} done`), h('span', { class: 'spacer' }),
        h('button', { class: 'btn ghost sm', onclick: () => { results = null; drawResults(); } }, icon('x'))),
      results.map(r => h('div', { class: 'li', style: { alignItems: 'flex-start' } },
        h('span', { class: r.status === 'conflict' || r.status === 'error' || r.status === 'denied' ? 'err' : r.status === 'kept' || r.status === 'missing' ? 'muted' : 'good', style: { minWidth: '110px', fontWeight: 600 } }, WORDS[r.status] || r.status),
        h('div', { class: 'grow col', style: { gap: '2px', minWidth: 0 } },
          h('b', { class: 'ellipsis' }, r.lane),
          r.detail || r.deleted || r.files ? h('span', { class: 'muted small' }, [r.deleted && r.status !== 'deleted' ? 'Deleted after merging. ' : '', r.detail || '', r.files ? ': ' + r.files.join(', ') : ''].join('').trim()) : null),
        r.status === 'conflict' ? h('a', { class: 'btn sm', href: R.u('newpull', { head: r.lane }) }, icon('pr'), 'Open a pull request') : null))));
  }

  function drawTable() {
    const list = visible();
    const sels = list.filter(pickable);
    const all = sels.length > 0 && sels.every(l => sel.has(l.name));
    const mergedList = data.lanes.filter(l => l.merged && l.name !== into);
    count.textContent = plural(data.lanes.length, 'lane', 'lanes');
    fill(out, h('div', { class: 'card', style: { overflow: 'hidden' } }, list.length ? h('div', { class: 'scrollx' }, h('table', { class: 'table lanes' },
      h('thead', {}, h('tr', {}, h('th', { style: { width: '34px' } }, (data.canMerge || data.canAdmin) ? h('input', { type: 'checkbox', checked: all, title: 'Select all shown', onchange: e => { sels.forEach(l => (e.target.checked ? sel.add(l.name) : sel.delete(l.name))); drawBar(); drawTable(); } }) : null),
        h('th', {}, 'Lane'), h('th', {}, 'Latest moment'), h('th', {}, 'Against ' + data.default), h('th', {}))),
      h('tbody', {}, list.map(l => h('tr', { class: sel.has(l.name) ? 'on' : '' },
        h('td', {}, pickable(l) && (data.canMerge || data.canAdmin) ? h('input', { type: 'checkbox', checked: sel.has(l.name), onchange: e => toggle(l.name, e.target.checked) }) : null),
        h('td', { style: { maxWidth: '240px' } }, h('div', { class: 'row', style: { gap: '6px', flexWrap: 'nowrap' } }, icon('lane', 'ficon'), h('a', { class: 'ellipsis', title: l.name, href: R.u('files', { ref: l.default ? '' : l.name }) }, l.name),
          l.default ? h('span', { class: 'chip' }, 'default') : null, l.merged ? h('span', { class: 'chip plain', title: 'Everything on it is already in ' + data.default }, 'merged') : null,
          l.pr ? h('a', { class: 'chip plain', href: R.u('pull', { n: l.pr }), title: 'Open pull request' }, '#' + l.pr) : null)),
        h('td', { class: 'small', style: { maxWidth: '300px' } }, h('div', { class: 'ellipsis', title: l.msg }, l.msg), h('div', { class: 'muted' }, `${l.author} · ${ago(l.time)}`)),
        h('td', { class: 'small muted', style: { whiteSpace: 'nowrap' } }, l.default ? '' : `${l.ahead} ahead · ${l.behind} behind`),
        h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
          l.default ? null : h('a', { class: 'btn sm ghost', href: R.u('compare', { a: data.default, b: l.name }) }, 'Compare'), ' ',
          l.canDelete ? h('button', { class: 'btn sm ghost danger', title: 'Delete this lane', onclick: async () => { if (await deleteLane(R, l, data.default, data.canMerge)) { data = await laneInfo(R, true); sel.delete(l.name); drawAll(); } } }, icon('trash')) : null))))))
      : h('div', { class: 'empty' }, filter ? 'No lane matches.' : 'No lanes yet.')),
    mergedList.length && data.canAdmin || mergedList.length && data.canMerge
      ? h('div', { class: 'row', style: { marginTop: '10px' } }, h('button', { class: 'btn sm', onclick: () => { mergedList.forEach(l => sel.add(l.name)); drawBar(); drawTable(); } }, icon('check'), `Select the ${plural(mergedList.length, 'merged lane', 'merged lanes')}`), h('span', { class: 'hint' }, `They are already in ${into}; deleting them loses nothing.`)) : null);
  }
  const drawAll = () => { drawBar(); drawResults(); drawTable(); };

  const search = h('input', { class: 'input', placeholder: 'Filter lanes…', style: { width: '220px' }, oninput: e => { filter = e.target.value; drawTable(); } });
  const sorter = h('select', { class: 'input', style: { width: 'auto' }, onchange: e => { sortBy = e.target.value; drawTable(); } },
    [['recent', 'Most recent'], ['name', 'Name'], ['ahead', 'Most unmerged work']].map(([v, l]) => h('option', { value: v }, l)));
  box.replaceChildren(
    h('div', { class: 'row wrap', style: { marginBottom: '12px' } }, h('h3', {}, 'All lanes'), count, h('span', { class: 'spacer' }), search, sorter,
      h('a', { class: 'btn', href: R.u('lanes') }, icon('mark'), 'Lanes & marks')),
    bar, resultsBox, out);
  drawAll();
}
