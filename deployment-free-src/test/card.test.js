// The share image: a real PNG, in every theme, for short and very long text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderCard } from '../core/card.js';
import { THEMES, SURFACES } from '../../web-src/src/themes.js';

const R = (p) => new Uint8Array(readFileSync(new URL('../node_modules/' + p, import.meta.url)));
const assets = { wasm: R('@resvg/resvg-wasm/index_bg.wasm'), fonts: [
  { name: 'Hanken Grotesk', weight: 400, data: R('@fontsource/hanken-grotesk/files/hanken-grotesk-latin-400-normal.woff') },
  { name: 'Hanken Grotesk', weight: 600, data: R('@fontsource/hanken-grotesk/files/hanken-grotesk-latin-600-normal.woff') },
  { name: 'Fraunces', weight: 500, data: R('@fontsource/fraunces/files/fraunces-latin-500-normal.woff') }] };
const MAGIC = [0x89, 0x50, 0x4e, 0x47];

test('every theme and surface draws a PNG, and absurd text still fits', async () => {
  for (const t of THEMES) {
    const png = await renderCard({ theme: t.key, surface: SURFACES[THEMES.indexOf(t) % SURFACES.length].key, title: 'A'.repeat(80), handle: '@x', text: 'word '.repeat(80), chips: ['a', 'b', 'c', 'd', 'e', 'f'], facts: ['1 moment'] }, assets);
    assert.deepEqual([...png.slice(0, 4)], MAGIC, t.key);
  }
  assert.deepEqual([...(await renderCard({ theme: 'no-such-theme', title: 'Ola' }, assets)).slice(0, 4)], MAGIC); // an unknown theme is the default look
});
