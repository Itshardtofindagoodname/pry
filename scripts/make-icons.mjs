// Derives every raster icon from the logo SVGs in icons/ (uses the resvg engine the free server already depends on):
//   node scripts/make-icons.mjs
// Writes into icons/:
//   pry-glyph.png    the mark alone, white on transparent (the UIs tint it with CSS masks)
//   pry-app.png      the 512 px app tile: share-image fallback and touch icon
//   pry-app-64.png   small tile for favicons
//   pry-share.png    1200x630 link-preview picture: the logo and its name on the default (Chalk) colours
//   pry.ico          16-256 px Windows icon (scripts/make-winres.py embeds it into pry.exe and pry-setup.exe)
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '../deployment-free-src/node_modules/@resvg/resvg-wasm/index.mjs';

const dir = new URL('../icons/', import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), 'utf8');
await initWasm(readFileSync(createRequire(import.meta.url).resolve('../deployment-free-src/node_modules/@resvg/resvg-wasm/index_bg.wasm')));
const png = (svg, w) => new Resvg(svg, { fitTo: { mode: 'width', value: w } }).render().asPng();

const tile = read('app-icon.svg');
// the mark sits at (24,20) in the 168-unit symbol; a tight square around it, filled white
const glyph = read('symbol-mono.svg').replace('viewBox="0 0 168 168"', 'viewBox="19 20 130 130"').replace('fill="#000" stroke="#000"', 'fill="#fff" stroke="#fff"') // not the mask's own black cut;

writeFileSync(new URL('pry-glyph.png', dir), png(glyph, 512));
writeFileSync(new URL('pry-app.png', dir), png(tile, 512));
writeFileSync(new URL('pry-app-64.png', dir), png(tile, 64));

// the logo and its name, large, on Chalk (the site's default colours): background, ink for the name, green for the mark, amber for the cut
const CHALK = { bg: '#F5F6F4', ink: '#15201C', mark: '#14513F', cut: '#D9902B' };
{
  const logo = read('logo-light.svg'), cutSrc = read('app-icon.svg');
  const clip = /<clipPath id="m9c">[\s\S]*?<\/clipPath>/.exec(cutSrc)[0].replace(/m9c/g, 'm1c');
  const stripe = `<path d="M-6 92 L126 54" stroke="${CHALK.cut}" stroke-width="11" clip-path="url(#m1c)"/>`;
  const inner = logo.replace(/^<svg[^>]*>/, '').replace('</svg>', '').replace(/<rect[^>]*\/>/, '')
    .replace('<g mask="url(#m1)"', clip + stripe + '<g mask="url(#m1)"')
    .replace(/fill="#242321" stroke="#242321" stroke-width="3"/, `fill="${CHALK.mark}" stroke="${CHALK.mark}" stroke-width="3"`)
    .replace(/stroke="#242321"/g, `stroke="${CHALK.ink}"`);
  writeFileSync(new URL('pry-share.png', dir), png(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="${CHALK.bg}"/><g transform="translate(79 96) scale(2.4)">${inner}</g></svg>`, 1200));
}

const sizes = [16, 24, 32, 48, 64, 128, 256], blobs = sizes.map((s) => png(tile, s));
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let at = head.length;
sizes.forEach((s, i) => {
  const o = 6 + 16 * i;
  head[o] = head[o + 1] = s === 256 ? 0 : s;
  head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
  head.writeUInt32LE(blobs[i].length, o + 8); head.writeUInt32LE(at, o + 12);
  at += blobs[i].length;
});
writeFileSync(new URL('pry.ico', dir), Buffer.concat([head, ...blobs]));
console.log('wrote pry-glyph.png, pry-app.png, pry-app-64.png, pry.ico');
