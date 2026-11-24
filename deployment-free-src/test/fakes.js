import assert from 'node:assert/strict';

// A stand-in for the Upstash REST API. Its EVAL mirrors the Lua script in upstash.js line for line, so these tests
// check the adapter's protocol and logic; the script itself is proved on the real database by /api/admin/selftest.
export function fakeUpstash() {
  const data = new Map();
  const ttl = new Map();
  const log = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://redis.example', 'only the configured address is called');
    assert.equal(init.headers.authorization, 'Bearer tok');
    assert.equal(init.redirect, 'error');
    const a = JSON.parse(init.body);
    log.push(a);
    let result;
    switch (a[0]) {
      case 'GET': result = data.get(a[1]) ?? null; break;
      case 'MGET': result = a.slice(1).map((k) => data.get(k) ?? null); break;
      case 'DEL': result = data.delete(a[1]) ? 1 : 0; break;
      case 'SCAN': {
        const pat = a[a.indexOf('MATCH') + 1];
        const prefix = pat.slice(0, -1).replace(/\\(.)/g, '$1');
        result = ['0', [...data.keys()].filter((k) => k.startsWith(prefix))];
        break;
      }
      case 'EVAL': {
        const [, , , key, mode, ver, raw, op, secs] = a;
        const cur = data.get(key);
        let ok = true;
        if (mode === 'absent' && cur !== undefined) ok = false;
        if (mode === 'ver' && (cur === undefined || !cur.startsWith(ver + '|'))) ok = false;
        if (ok) {
          if (op === 'del') data.delete(key); else { data.set(key, raw); ttl.set(key, Number(secs)); }
        }
        result = ok ? 1 : 0;
        break;
      }
      default: return new Response(JSON.stringify({ error: 'ERR unknown command' }), { status: 400 });
    }
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  return { fetchImpl, data, ttl, log };
}


export function fakeSdk() {
  const m = new Map();
  return {
    m,
    async put(key, body, opts) {
      assert.equal(opts.access, 'private');
      assert.equal(opts.allowOverwrite, false);
      assert.equal(opts.addRandomSuffix, false);
      if (m.has(key)) throw new Error('This blob already exists, use `allowOverwrite: true` to overwrite it');
      m.set(key, Buffer.from(body));
    },
    async get(key, opts) {
      assert.equal(opts.access, 'private');
      const b = m.get(key);
      return b ? { statusCode: 200, stream: new Response(b).body } : null;
    },
    async del(key) { if (!m.delete(key)) throw new Error('The requested blob does not exist (not found)'); },
  };
}

