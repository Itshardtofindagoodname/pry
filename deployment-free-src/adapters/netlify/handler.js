// Netlify entry: wires the host-neutral core to Netlify Blobs. Like the Vercel entry it fails closed: with no admin token
// or no storage it answers 503 with what to fix and serves nothing else.
import zlib from 'node:zlib';
import { createHandler } from '../../core/router.js';
import { netlifyKV, netlifyBlobs } from './blobs.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// A round trip through the storage, run by the deployer at /api/admin/selftest right after deploying.
async function selftest(kv, blobs) {
  const checks = [];
  const run = async (name, fn) => {
    const t = Date.now();
    try { await fn(); checks.push({ name, ok: true, ms: Date.now() - t }); } catch (e) { checks.push({ name, ok: false, ms: Date.now() - t, error: String(e?.message || e).slice(0, 200) }); }
  };
  const id = crypto.randomUUID();
  await run('storage: write and read back a document', async () => {
    const v = await kv.put(`selftest:${id}`, { a: 1 }, { ifVersion: null });
    const got = await kv.get(`selftest:${id}`);
    if (!got || got.version !== v || got.value.a !== 1) throw new Error('read-back mismatch');
  });
  await run('storage: compare-and-swap refuses a stale version', async () => {
    const cur = await kv.get(`selftest:${id}`);
    await kv.put(`selftest:${id}`, { a: 2 }, { ifVersion: cur.version });
    let refused = false;
    try { await kv.put(`selftest:${id}`, { a: 3 }, { ifVersion: cur.version }); } catch (e) { refused = e?.name === 'ConflictError'; }
    if (!refused) throw new Error('a stale write was accepted');
    await kv.delete(`selftest:${id}`);
  });
  await run('storage: write and read back a pack', async () => {
    const key = `selftest/${id}.bin`;
    await blobs.put(key, new Uint8Array([1, 2, 3]));
    const got = await blobs.get(key);
    if (!got || got.length !== 3 || got[2] !== 3) throw new Error('read-back mismatch');
    await blobs.delete(key);
  });
  return { ok: checks.every((c) => c.ok), checks };
}

// deps.getStore is for tests; on Netlify it comes from @netlify/blobs, which finds its credentials by itself.
export function buildNetlifyHandler(env = process.env, deps = {}) {
  let getStore;
  const serve = async (request, ctx) => {
    if (typeof zlib.zstdDecompressSync !== 'function') return json(503, { error: 'This host runs a Node.js that is too old (22.15 or newer is needed).' });
    const adminToken = env.PRY_ADMIN_TOKEN || '';
    if (adminToken.length < 16) return json(503, { error: 'Set the PRY_ADMIN_TOKEN environment variable (16 or more characters) and deploy again.' });
    let handle;
    try {
      getStore ??= deps.getStore ?? (await import('@netlify/blobs')).getStore;
      // Netlify gives every request its own short-lived storage credentials. A store opened during an earlier request keeps the
      // old ones, and once they run out every call on that warm server fails ("Something went wrong" that comes and goes).
      // So the stores are opened afresh for each request (this makes no network call) and nothing is kept between requests.
      const kv = netlifyKV(getStore({ name: 'pry-data', consistency: 'strong' }));
      const blobs = netlifyBlobs(getStore({ name: 'pry-packs', consistency: 'strong' }));
      const mb = Number(env.PRY_ACCOUNT_CAP_MB);
      handle = createHandler({
        kv, blobs, config: {
          adminToken, name: env.PRY_ORG_NAME || 'Pry', signupOpen: env.PRY_SIGNUP !== 'closed',
          ...(/^https:\/\/[^/\s]+$/.test(env.PRY_PUBLIC_URL || '') ? { publicUrl: env.PRY_PUBLIC_URL } : {}), // your own domain, if the site has one
          maxBody: 3.5 * 2 ** 20, // a Netlify function takes at most 6 MB per request, and binary bodies grow by a third on the way in
          ...(mb > 0 ? { accountCapBytes: mb * 2 ** 20 } : {}), trashDays: Number(env.PRY_TRASH_DAYS) || 30, putsPerDay: Number(env.PRY_PUTS_PER_DAY) || 100,
          selftest: () => selftest(kv, blobs),
        },
      });
    } catch (e) {
      return json(503, { error: 'Storage is not available: ' + String(e?.message || 'unknown').slice(0, 200) });
    }
    return handle(request, ctx);
  };
  // "/" is routed through the function so link previews get absolute tags, but the home page must never depend on it:
  // if the function cannot start (no token, no storage) or fails, hand out the plain app page instead of an error.
  return async (request, ctx) => {
    const res = await serve(request, ctx).catch(() => null);
    if ((!res || res.status >= 500) && new URL(request.url).pathname === '/' && typeof __PRY_SHELL__ === 'string') return new Response(__PRY_SHELL__, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    return res ?? json(500, { error: 'Something went wrong.' });
  };
}
