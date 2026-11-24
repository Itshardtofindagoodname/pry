import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from './helpers.js';
import { runMatrix, expect, KINDS, PERSONAS } from './matrix.js';
import { ROUTES } from '../core/router.js';

test('permission matrix: ROUTES x personas x repo kinds (in-process)', async () => {
  const cells = await runMatrix(() => makeServer());
  assert.ok(cells > 700, `only ${cells} cells ran`);
});

test('matrix table covers every route, persona and kind', () => {
  for (const r of ROUTES) for (const k of Object.keys(KINDS)) for (const p of PERSONAS) assert.ok(expect(r, k, p), `${r.pattern} ${k} ${p}`);
});
