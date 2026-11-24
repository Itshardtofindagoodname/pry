// The picture a link shows when someone shares a person or a project: a 1200x630 PNG in the owner's own theme.
// renderCard(spec, assets) draws it with satori (layout to SVG) and resvg (SVG to PNG). The fonts and the resvg engine
// come in as `assets` so this file also runs in plain Node; card-assets.js supplies them in the deployed bundle.
import satori from 'satori';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { themeOf } from '../../web-src/src/themes.js';

let engine;
const ready = (wasm) => (engine ??= initWasm(wasm).catch((e) => { engine = null; throw e; }));
const exact = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

const el = (type, style, ...kids) => {
  const children = kids.flat().filter((k) => k !== null && k !== undefined && k !== false);
  return { type, props: { style: { display: 'flex', ...style }, children: children.length === 1 ? children[0] : children } };
};
const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };

// A lane with moments on it: the shape Pry draws everywhere, here as a quiet mark on the right edge.
function rail(t) {
  const nodes = [[40, 70, t.accent], [40, 190, t.ember], [40, 300, t.accent], [40, 420, t.accent], [40, 540, t.ember]];
  return el('div', { position: 'absolute', right: 56, top: 0, width: 80, height: 630 }, { type: 'svg', props: { width: 80, height: 630, viewBox: '0 0 80 630',
    children: [
      { type: 'line', props: { x1: 40, y1: 0, x2: 40, y2: 630, stroke: t.border, 'stroke-width': 3 } },
      { type: 'path', props: { d: 'M40 190 C 40 240, 8 250, 8 300 L 8 420 C 8 450, 40 450, 40 480', fill: 'none', stroke: t.accent, 'stroke-width': 3, 'stroke-opacity': 0.5 } },
      ...nodes.map(([cx, cy, fill]) => ({ type: 'circle', props: { cx, cy, r: 11, fill, stroke: t.bg, 'stroke-width': 5 } })),
    ] } });
}

/** spec: { theme, surface, title, handle?, text?, chips?: string[], facts?: string[] } -> PNG bytes (Uint8Array) */
export async function renderCard(spec, assets) {
  const t = themeOf(spec.theme);
  await ready(assets.wasm);
  const title = clip(spec.title, 40);
  const size = title.length <= 12 ? 120 : title.length <= 22 ? 92 : title.length <= 30 ? 70 : 56;
  const glass = spec.surface === 'glass', hard = spec.surface === 'hard';
  const bg = glass
    ? `radial-gradient(circle at 12% 0%, ${t.accent}55, transparent 55%), radial-gradient(circle at 100% 100%, ${t.ember}44, transparent 50%), ${t.bg}`
    : t.bg;
  const tree = el('div', { width: 1200, height: 630, background: bg, color: t.text, fontFamily: 'Hanken Grotesk', padding: 64, boxSizing: 'border-box', position: 'relative', flexDirection: 'column', justifyContent: 'space-between',
    ...(hard ? { border: `10px solid ${t.text}` } : {}) },
    rail(t),
    el('div', { alignItems: 'center' },
      el('div', { fontFamily: 'Fraunces', fontWeight: 500, fontSize: 52, letterSpacing: -1, color: t.accent }, 'pry')),
    el('div', { flexDirection: 'column', maxWidth: 900 },
      el('div', { fontFamily: 'Fraunces', fontWeight: 500, fontSize: size, lineHeight: 1.02, letterSpacing: -2 }, title),
      spec.handle ? el('div', { marginTop: 18, fontSize: 40, fontWeight: 600, color: t.accent }, spec.handle) : null,
      spec.text ? el('div', { marginTop: 26, fontSize: 32, lineHeight: 1.4, color: t.muted }, clip(spec.text, 150)) : null),
    el('div', { alignItems: 'center', justifyContent: 'space-between', maxWidth: 900 },
      el('div', {}, (spec.chips || []).slice(0, 4).map((c) =>
        el('div', { marginRight: 12, padding: '6px 18px', borderRadius: hard ? 4 : 999, border: `2px solid ${t.border}`, background: t.surface, fontSize: 26, color: t.text }, clip(c, 18)))),
      el('div', { fontSize: 28, color: t.muted }, (spec.facts || []).join('   '))));
  const svg = await satori(tree, { width: 1200, height: 630, fonts: assets.fonts.map((f) => ({ name: f.name, weight: f.weight, style: f.style || 'normal', data: exact(f.data) })) });
  return new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng();
}
