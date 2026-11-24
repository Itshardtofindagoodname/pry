import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { serve } from '../adapters/node.js';

test('the web app is served with strict headers, files stay inside web/, unknown pages get the app', async () => {
  assert.ok(existsSync(new URL('../../deployment-free/index.html', import.meta.url)), 'run `npm run build` in deployment-free-src first');
  const s = await serve({ config: { adminToken: 'deployer-token-0123456789', signupOpen: true } });
  try {
    const home = await fetch(s.url + '/');
    const html = await home.text();
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    for (const f of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) assert.equal((await fetch(s.url + f[1])).status, 200, f[1]);
    const spa = await fetch(s.url + '/some/deep/link');
    assert.match(await spa.text(), /<div id="app">/);
    for (const evil of ['/..%2fdeployment-free-src%2fpackage.json', '/%2e%2e/deployment-free-src/package.json', '/..%5cdeployment-free-src%5cpackage.json']) {
      const r = await fetch(s.url + evil);
      assert.ok(!(await r.text()).includes('pry-free-src'), evil + ' must not read outside web/');
    }
    const ping = await (await fetch(s.url + '/api/ping')).json();
    assert.equal(ping.free, 1);
  } finally { await s.close(); }
});
