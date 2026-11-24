// Settle a pull request's conflicts in the browser. Every conflicting file needs an answer before Merge turns on;
// the server checks them all again and either merges everything or changes nothing.
import { h, icon, toast, plural } from '../ui.js';
import { api, go } from '../api.js';
import { createEditor } from '../editor.js';
import { conflictExt, hasMarkers } from '../conflicts.js';

export async function resolvePage(box, R, q) {
  const n = +q.get('n');
  if (!R.canWrite) throw new Error('You need write access to this project to settle conflicts.');
  const d = await api(`/r/${R.name}/threads/${n}/conflicts`);
  const back = R.u('pull', { n });
  if (!d.files.length) return box.replaceChildren(h('div', { class: 'empty card pad' }, h('h3', {}, 'Nothing conflicts any more'), h('a', { class: 'btn', href: back }, 'Back to #' + n)));

  const lane = d.lane, base = d.base;
  const parts = [];                       // one per file: { done(), answer() }
  let how = 'join';
  const foot = h('div', { class: 'card pad col rv-foot' });
  const msg = h('input', { class: 'input', style: { flex: '1 1 220px', minWidth: '0' }, placeholder: how === 'join' ? `Merge #${n}: ${d.title}` : `${d.title} (#${n})` });

  const cards = d.files.map(c => {
    const status = h('span', { class: 'badge' });
    const head = (...extra) => h('div', { class: 'codehead' }, icon('file'), h('b', { class: 'mono' }, c.path), status, h('span', { class: 'spacer' }), ...extra);
    const mark = ok => { status.className = 'badge ' + (ok ? 'ok' : 'warn'); status.textContent = ok ? 'Settled' : 'Needs a decision'; };

    if (c.kind === 'text') {
      const crlf = /\r\n/.test(c.ours) && !/(^|[^\r])\n/.test(c.ours); // a CRLF file is edited as LF and sent back as CRLF
      const lf = t => (crlf ? t.replace(/\r\n/g, '\n') : t);
      const host = h('div', { class: 'rv-host' });
      let ed;
      const settled = () => !hasMarkers(ed.getValue(), d.oursLabel, d.theirsLabel);
      const upd = () => { mark(settled()); drawFoot(); };
      const set = t => ed.setValue(lf(t));
      const card = h('div', { class: 'card', style: { overflow: 'hidden' } },
        head(h('button', { class: 'btn sm', onclick: () => set(c.ours) }, `Take all of ${base}`), h('button', { class: 'btn sm', onclick: () => set(c.theirs) }, `Take all of ${lane}`),
          h('button', { class: 'btn sm ghost', title: 'Back to the merge as it started', onclick: () => set(c.merged) }, icon('undo'), 'Start over')), host);
      ed = createEditor({ parent: host, doc: lf(c.merged), filename: c.path, lineSep: true, extensions: conflictExt(), onChange: upd });
      mark(settled());
      parts.push({ done: settled, answer: () => ({ content: crlf ? ed.getValue().replace(/\n/g, '\r\n') : ed.getValue() }) });
      return card;
    }

    // a file the browser can't merge line by line: pick which version stands
    const opts = {
      binary: [['ours', `Keep ${base}'s version`], ['theirs', `Use ${lane}'s version`]],
      'ours-deleted': [['theirs', `Keep the edited file from ${lane}`], ['none', `Delete it (as ${base} did)`]],
      'theirs-deleted': [['ours', `Keep the edited file from ${base}`], ['none', `Delete it (as ${lane} did)`]],
    }[c.kind];
    const why = { binary: 'Both changed this file and it isn’t text the browser can merge.', 'ours-deleted': `${base} deleted this file, but ${lane} edited it.`, 'theirs-deleted': `${lane} deleted this file, but ${base} edited it.` }[c.kind];
    let pick = '';
    const row = h('div', { class: 'row wrap', style: { padding: '14px' } });
    const draw = () => { row.replaceChildren(...opts.map(([k, l]) => h('button', { class: 'btn' + (pick === k ? ' primary' : ''), onclick: () => { pick = k; draw(); mark(true); drawFoot(); } }, pick === k ? icon('check') : null, l))); };
    draw(); mark(false);
    parts.push({ done: () => !!pick, answer: () => ({ take: pick }) });
    return h('div', { class: 'card', style: { overflow: 'hidden' } }, head(), h('p', { class: 'muted small', style: { margin: '12px 14px 0' } }, why), row);
  });

  function drawFoot() {
    const left = parts.filter(p => !p.done()).length;
    const pickHow = k => { how = k; msg.placeholder = k === 'join' ? `Merge #${n}: ${d.title}` : `${d.title} (#${n})`; drawFoot(); };
    const seg = h('div', { class: 'seg' }, [['join', 'Join', 'Keep every moment and add one joining moment'], ['squash', 'Squash', 'One new moment with the whole change']].map(([k, l, tip]) => h('button', { class: how === k ? 'on' : '', title: tip, onclick: () => pickHow(k) }, l)));
    foot.replaceChildren(h('div', { class: 'row wrap' },
      left ? h('b', { class: 'err' }, `${plural(left, 'file', 'files')} left to settle`) : h('b', { class: 'ok' }, icon('check'), ' All settled'), h('span', { class: 'muted small' }, `${d.files.length - left} of ${d.files.length}`),
      h('span', { class: 'spacer' }), seg, msg, h('button', { class: 'btn primary', disabled: left > 0, onclick: merge }, icon('merge'), `Merge into ${base}`)));
  }

  let sending = false;
  async function merge() {
    if (sending) return;
    sending = true;
    try {
      const files = {};
      d.files.forEach((c, i) => { files[c.path] = parts[i].answer(); });
      await api(`/r/${R.name}/threads/${n}/resolve`, { method: 'POST', body: { how, message: msg.value, tip: d.tip, head: d.head, files } });
      toast(`Settled ${plural(d.files.length, 'file', 'files')} and merged #${n}`);
      go(`/p/${R.name}/pull`, { n });
    } catch (e) { toast(e.message, true); sending = false; }
  }

  box.replaceChildren(
    h('div', { class: 'row wrap', style: { marginBottom: '6px' } }, h('a', { class: 'btn ghost sm', href: back }, icon('x'), `Back to #${n}`)),
    h('h2', { class: 'ttitle' }, 'Settle the conflicts'),
    h('p', { class: 'muted', style: { margin: '4px 0 16px' } }, `#${n} ${d.title}: ${lane} into ${base}. In each file, use the buttons above every clash to keep one side or both, or type your own text. Nothing changes until you merge.`),
    h('div', { class: 'col', style: { gap: '16px' } }, cards, foot));
  drawFoot();
}
