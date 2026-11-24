import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveAccess, LEVELS, maxLevel } from '../core/access.js';

const n = (id, kind, visibility, people = {}, owner = 'olga') => ({ id, kind, owner, visibility, people });
const P = { null: null, stranger: { name: 'zed' }, owner: { name: 'olga' }, folderReader: { name: 'rita' },
  folderWriter: { name: 'walt' }, folderAdmin: { name: 'adam' }, repoOnlyReader: { name: 'ron' } };
const folderPeople = () => ({ rita: 'read', walt: 'write', adam: 'admin' });

// expected levels follow the persona order above
const ORDER = Object.keys(P);
const scenarios = {
  'private folder + inherit repo': {
    chain: [n('f', 'folder', 'private', folderPeople()), n('r', 'repo', 'inherit', { ron: 'read' })],
    want: ['none', 'none', 'admin', 'read', 'write', 'admin', 'read'] },
  'public folder + inherit repo': {
    chain: [n('f', 'folder', 'public', folderPeople()), n('r', 'repo', 'inherit', { ron: 'read' })],
    want: ['read', 'read', 'admin', 'read', 'write', 'admin', 'read'] },
  'public folder + private repo': {
    chain: [n('f', 'folder', 'public', folderPeople()), n('r', 'repo', 'private', { ron: 'read' })],
    want: ['none', 'none', 'admin', 'none', 'none', 'admin', 'read'] },
  'private folder + private repo with explicit people': {
    chain: [n('f', 'folder', 'private', folderPeople()), n('r', 'repo', 'private', { ron: 'write' })],
    want: ['none', 'none', 'admin', 'none', 'none', 'admin', 'write'] },
  'nested 3 deep': {
    chain: [n('f', 'folder', 'private', { rita: 'read', adam: 'admin' }), n('g', 'folder', 'inherit', { walt: 'write' }), n('r', 'repo', 'inherit', { ron: 'read' })],
    want: ['none', 'none', 'admin', 'read', 'write', 'admin', 'read'] },
  'top-level repo public': {
    chain: [n('r', 'repo', 'public', { ron: 'write' })],
    want: ['read', 'read', 'admin', 'read', 'read', 'read', 'write'] },
  'top-level repo private': {
    chain: [n('r', 'repo', 'private', { ron: 'read' })],
    want: ['none', 'none', 'admin', 'none', 'none', 'none', 'read'] },
  'top-level repo inherit is private': {
    chain: [n('r', 'repo', 'inherit', {})],
    want: ['none', 'none', 'admin', 'none', 'none', 'none', 'none'] },
  'public repo under private folder is treated as private': {
    chain: [n('f', 'folder', 'private', folderPeople()), n('r', 'repo', 'public', { ron: 'read' })],
    want: ['none', 'none', 'admin', 'read', 'write', 'admin', 'read'] },
  'public repo under inherit folder under private root is private': {
    chain: [n('f', 'folder', 'private', {}), n('g', 'folder', 'inherit', {}), n('r', 'repo', 'public', {})],
    want: ['none', 'none', 'admin', 'none', 'none', 'none', 'none'] },
  'public repo under inherit top-level folder is private': {
    chain: [n('g', 'folder', 'inherit', {}), n('r', 'repo', 'public', {})],
    want: ['none', 'none', 'admin', 'none', 'none', 'none', 'none'] },
};

for (const [name, { chain, want }] of Object.entries(scenarios)) {
  test(`matrix: ${name}`, () => {
    ORDER.forEach((persona, i) => assert.equal(effectiveAccess(P[persona], chain), want[i], `${name} / ${persona}`));
  });
}

test('folder admin keeps admin on a private repo they are not listed on', () => {
  const chain = [n('f', 'folder', 'private', { adam: 'admin' }), n('r', 'repo', 'private', {})];
  assert.equal(effectiveAccess({ name: 'adam' }, chain), 'admin');
});

test('the target own people entry is used as listed', () => {
  assert.equal(effectiveAccess({ name: 'ron' }, [n('f', 'folder', 'private', {}), n('r', 'repo', 'private', { ron: 'admin' })]), 'admin');
  assert.equal(effectiveAccess({ name: 'ron' }, [n('f', 'folder', 'private', {}), n('r', 'repo', 'private', { ron: 'read' })]), 'read');
});

test('names compare case-insensitively and prototype keys never match', () => {
  const chain = [n('r', 'repo', 'private', { ron: 'read' }, 'Olga')];
  assert.equal(effectiveAccess({ name: 'RON' }, chain), 'read');
  assert.equal(effectiveAccess({ name: 'OLGA' }, chain), 'admin');
  for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(effectiveAccess({ name: bad }, chain), 'none', bad);
  }
});

test('fails closed on junk', () => {
  assert.equal(effectiveAccess({ name: 'ron' }, [n('r', 'repo', 'private', { ron: 'root' })]), 'none');
  assert.equal(effectiveAccess({ name: 'ron' }, [n('r', 'repo', 'bogus', {})]), 'none');
  assert.equal(effectiveAccess(null, [n('r', 'repo', 'bogus', {})]), 'none');
  assert.equal(effectiveAccess({ name: 'ron' }, []), 'none');
  assert.equal(effectiveAccess({ name: 'ron' }, null), 'none');
  for (const bad of [null, undefined, 'x', 7]) {
    assert.equal(effectiveAccess({ name: 'olga' }, [bad, n('r', 'repo', 'public', {})]), 'none');
    assert.equal(effectiveAccess(null, [n('f', 'folder', 'public', {}), bad]), 'none');
  }
  assert.equal(effectiveAccess({ name: 'deployer', deployer: true }, [n('r', 'repo', 'private', {})]), 'none');
});

test('maxLevel and LEVELS', () => {
  assert.deepEqual(LEVELS, { none: 0, read: 1, write: 2, admin: 3 });
  assert.equal(maxLevel('read', 'write'), 'write');
  assert.equal(maxLevel('none', 'none'), 'none');
});

// tiny seeded PRNG so failures reproduce
function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }; }

test('property: bounded, stranger-safe, monotone (2000 random cases)', () => {
  const rand = rng(12345);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const users = ['olga', 'rita', 'walt', 'adam', 'ron', 'zed'];
  const roles = ['read', 'write', 'admin'];
  const everyone = [null, ...users.map((name) => ({ name }))];
  for (let i = 0; i < 2000; i++) {
    const len = 1 + Math.floor(rand() * 6);
    const chain = Array.from({ length: len }, (_, k) => {
      const people = {};
      for (const u of users.slice(1, 5)) if (rand() < 0.3) people[u] = pick(roles);
      return n('n' + k, k === len - 1 ? 'repo' : 'folder', pick(['public', 'private', 'inherit']), people, pick(['olga', 'olga', 'rita']));
    });
    for (const u of everyone) {
      const lvl = effectiveAccess(u, chain);
      assert.ok(lvl in LEVELS);
      // zed is in no people map and owns nothing: no more than the anonymous caller gets
      if (u && u.name === 'zed') assert.equal(lvl, effectiveAccess(null, chain));
    }
    // a stranger on a private target with an empty people map gets nothing, whatever sits above it
    const deep = chain.map((c, k) => (k === len - 1 ? { ...c, visibility: 'private', people: {} } : c));
    assert.equal(effectiveAccess({ name: 'zed' }, deep), 'none');
    assert.equal(effectiveAccess(null, deep), 'none');
    // monotone: adding or raising one person never lowers anyone
    const j = Math.floor(rand() * len);
    const who = pick(users);
    const old = chain[j].people[who];
    const next = pick(roles);
    if (old && LEVELS[old] > LEVELS[next]) continue;
    const grown = chain.map((c, k) => (k === j ? { ...c, people: { ...c.people, [who]: next } } : c));
    for (const v of everyone) assert.ok(LEVELS[effectiveAccess(v, grown)] >= LEVELS[effectiveAccess(v, chain)], 'monotone');
  }
});

test('property: stranger on a private target with empty people gets none', () => {
  const rand = rng(99);
  for (let i = 0; i < 500; i++) {
    const chain = [n('f', 'folder', ['public', 'private', 'inherit'][Math.floor(rand() * 3)], { rita: 'admin' }), n('r', 'repo', 'private', {})];
    assert.equal(effectiveAccess({ name: 'zed' }, chain), 'none');
    assert.equal(effectiveAccess(null, chain), 'none');
  }
});
