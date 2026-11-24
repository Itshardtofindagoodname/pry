import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

// The same end-to-end scenario (the real `pry` program: connect, push, clone, pull, folders, privacy) through each
// host's real entry point, on faithful stand-ins for that host's storage.
for (const host of ['vercel', 'netlify']) {
  test(`the end-to-end scenario passes through the real ${host} entry point`, () => {
    const env = { ...process.env, E2E_SERVER: host };
    delete env.NODE_TEST_CONTEXT; // otherwise the inner run behaves as a sub-test and prints nothing
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/e2e/e2e.test.js'], { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /# pass 5\b/);
    assert.match(r.stdout, /# fail 0\b/);
  });
}
