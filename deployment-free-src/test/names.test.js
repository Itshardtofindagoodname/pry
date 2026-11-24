import test from 'node:test';
import assert from 'node:assert/strict';
import { validName, parseAddress, RESERVED, NameError } from '../core/names.js';

test('case-insensitive key', () => {
  assert.equal(validName('Alice'), 'alice');
  assert.equal(validName('alice'), validName('Alice'));
});

test('hostile names are rejected', () => {
  for (const bad of ['', '..', '.', '.hidden', 'a b', 'a/b', '%2e%2e', '\\x', 'аlice', 'x'.repeat(65), '-', 'a.', 'a\n', 'a\0', 'ａ', null, undefined, 7]) {
    assert.throws(() => validName(bad), NameError, JSON.stringify(bad));
  }
  assert.equal(validName('x'.repeat(64)), 'x'.repeat(64));
});

test('reserved words apply only to the top-level segment (R2)', () => {
  for (const r of RESERVED) {
    assert.throws(() => validName(r, { top: true }), NameError, r);
    assert.throws(() => validName(r.toUpperCase(), { top: true }), NameError, r);
  }
  assert.equal(validName('docs'), 'docs');
  assert.equal(validName('api', { top: false }), 'api');
});

test('parseAddress', () => {
  assert.deepEqual(parseAddress('team/sub/app'), ['team', 'sub', 'app']);
  assert.deepEqual(parseAddress('Team'), ['Team']);
  assert.deepEqual(parseAddress('team/docs/api'), ['team', 'docs', 'api']);
  assert.deepEqual(parseAddress('a/b/c/d/e/f/g/h').length, 8);
  for (const bad of ['team//app', 'team/../app', '/team', 'team/', '', 'team/.', 'team/%2e%2e/app', 'team/%2E/app',
    'team\\app', 'api/app', 'Docs/x', 'team/app.', 'a/b/c/d/e/f/g/h/i', 'team/аpp', null]) {
    assert.throws(() => parseAddress(bad), NameError, JSON.stringify(bad));
  }
});
