// The binary files card.js needs. esbuild embeds them (build.mjs sets the 'binary' loader for .woff and .wasm), so the
// deployed function has no files to read. Imported only when a card is first drawn.
import wasm from '../node_modules/@resvg/resvg-wasm/index_bg.wasm';
import hanken400 from '../node_modules/@fontsource/hanken-grotesk/files/hanken-grotesk-latin-400-normal.woff';
import hanken600 from '../node_modules/@fontsource/hanken-grotesk/files/hanken-grotesk-latin-600-normal.woff';
import fraunces500 from '../node_modules/@fontsource/fraunces/files/fraunces-latin-500-normal.woff';

export default {
  wasm,
  fonts: [
    { name: 'Hanken Grotesk', weight: 400, data: hanken400 },
    { name: 'Hanken Grotesk', weight: 600, data: hanken600 },
    { name: 'Fraunces', weight: 500, data: fraunces500 },
  ],
};
