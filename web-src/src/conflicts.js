// Merge-conflict blocks (<<<<<<< / ======= / >>>>>>>): finding them, and an editor extension that colours each side and
// puts "keep this / keep that / keep both" buttons above every clash.
import { StateField } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';

const clean = s => s.replace(/\r$/, '');

/** Every complete block in the lines: { start, mid, end } as 0-based line numbers of its three marker lines. */
export function blocksOf(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!clean(lines[i]).startsWith('<<<<<<< ')) continue;
    let mid = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = clean(lines[j]);
      if (l.startsWith('<<<<<<< ')) break;
      if (mid < 0 && l === '=======') mid = j;
      else if (mid >= 0 && l.startsWith('>>>>>>> ')) { out.push({ start: i, mid, end: j }); i = j; break; }
    }
  }
  return out;
}

export const countBlocks = text => (text.includes('<<<<<<< ') ? blocksOf(text.split('\n')).length : 0);

/** True while any marker line this merge wrote is still in the text, even a half-deleted block. */
export function hasMarkers(text, ours, theirs) {
  return text.split('\n').some(l => { l = clean(l); return l === '<<<<<<< ' + ours || l === '>>>>>>> ' + theirs; }) || countBlocks(text) > 0;
}

const sides = (lines, b) => ({ cur: lines.slice(b.start + 1, b.mid), inc: lines.slice(b.mid + 1, b.end) });

function take(view, el, how) {
  const doc = view.state.doc;
  const lines = Array.from({ length: doc.lines }, (_, i) => doc.line(i + 1).text);
  const pos = view.posAtDOM(el);
  const b = blocksOf(lines).find(x => doc.line(x.start + 1).from <= pos && pos <= doc.line(x.end + 1).to);
  if (!b) return;
  const { cur, inc } = sides(lines, b);
  const keep = how === 'cur' ? cur : how === 'inc' ? inc : [...cur, ...inc];
  let from = doc.line(b.start + 1).from, to = doc.line(b.end + 1).to;
  if (!keep.length) { if (to < doc.length) to++; else if (from > 0) from--; } // an empty answer takes its own line away too
  view.dispatch({ changes: { from, to, insert: keep.join('\n') }, scrollIntoView: true });
}

// the two buttons are named after the labels on the block's own marker lines
class Bar extends WidgetType {
  constructor(i, n, cur, inc) { super(); this.i = i; this.n = n; this.cur = cur; this.inc = inc; }
  eq(o) { return o.i === this.i && o.n === this.n && o.cur === this.cur && o.inc === this.inc; }
  toDOM(view) {
    const el = document.createElement('div');
    el.className = 'cm-cf-bar';
    const lab = document.createElement('span');
    lab.textContent = `Conflict ${this.i} of ${this.n}`;
    el.append(lab);
    for (const [how, text] of [['cur', 'Keep ' + this.cur], ['inc', 'Keep ' + this.inc], ['both', 'Keep both']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.className = 'cm-cf-' + how;
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', () => take(view, el, how));
      el.append(b);
    }
    return el;
  }
  ignoreEvent() { return true; }
}

export function conflictExt() {
  const field = StateField.define({
    create: decorate,
    update: (v, tr) => (tr.docChanged ? decorate(tr.state) : v),
    provide: f => EditorView.decorations.from(f),
  });
  return [field];
}

function decorate(state) {
  const doc = state.doc;
  if (doc.length > 4e6 || !doc.sliceString(0, Math.min(doc.length, 4e6)).includes('<<<<<<< ')) return Decoration.none;
  const lines = Array.from({ length: doc.lines }, (_, i) => doc.line(i + 1).text);
  const blocks = blocksOf(lines);
  const r = [];
  blocks.forEach((b, k) => {
    const at = i => doc.line(i + 1).from;
    const label = i => clean(lines[i]).replace(/^[<>]{7} ?/, '') || 'this side';
    r.push(Decoration.widget({ widget: new Bar(k + 1, blocks.length, label(b.start), label(b.end)), block: true, side: -1 }).range(at(b.start)));
    for (let i = b.start; i <= b.end; i++) {
      const cls = i === b.start || i === b.mid || i === b.end ? 'cm-cf-mark' : i < b.mid ? 'cm-cf-cur' : 'cm-cf-inc';
      r.push(Decoration.line({ class: 'cm-line-cf ' + cls }).range(at(i)));
    }
  });
  return Decoration.set(r, true);
}
