// Vercel entry: wires the host-neutral core to Upstash Redis (small documents) and private Vercel Blob (packs).
// It fails closed: with no admin token or no storage it answers 503 with what to fix, and serves nothing else.
import zlib from 'node:zlib';
import { createHandler } from '../../core/router.js';
import { upstashKV } from './upstash.js';
import { vercelBlobs } from './blobs.js';
import { toRequest, sendResponse } from '../node.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// A round trip through both stores, run by the deployer at /api/admin/selftest right after deploying.
async function selftest(kv, blobs) {
  const checks = [];
  const run = async (name, fn) => {
    const t = Date.now();
    try { await fn(); checks.push({ name, ok: true, ms: Date.now() - t }); } catch (e) { checks.push({ name, ok: false, ms: Date.now() - t, error: String(e?.message || e).slice(0, 200) }); }
  };
  const id = crypto.randomUUID();
  await run('redis: write and read back', async () => {
    const v = await kv.put(`selftest:${id}`, { a: 1 }, { ifVersion: null });
    const got = await kv.get(`selftest:${id}`);
    if (!got || got.version !== v || got.value.a !== 1) throw new Error('read-back mismatch');
  });
  await run('redis: compare-and-swap refuses a stale version', async () => {
    const cur = await kv.get(`selftest:${id}`);
    await kv.put(`selftest:${id}`, { a: 2 }, { ifVersion: cur.version });
    let refused = false;
    try { await kv.put(`selftest:${id}`, { a: 3 }, { ifVersion: cur.version }); } catch (e) { refused = e?.name === 'ConflictError'; }
    if (!refused) throw new Error('a stale write was accepted');
    await kv.delete(`selftest:${id}`);
  });
  await run('blob storage: private write and read back', async () => {
    const key = `selftest/${id}.bin`;
    await blobs.put(key, new Uint8Array([1, 2, 3]));
    const got = await blobs.get(key);
    if (!got || got.length !== 3 || got[2] !== 3) throw new Error('read-back mismatch');
    await blobs.delete(key);
  });
  return { ok: checks.every((c) => c.ok), checks };
}

export function buildHandler(env = process.env, { sdk, fetchImpl } = {}) {
  let ready;
  return async (request, ctx) => {
    if (!ready) {
      if (typeof zlib.zstdDecompressSync !== 'function') return json(503, { error: 'This host runs a Node.js that is too old (22.15 or newer is needed).' });
      const adminToken = env.PRY_ADMIN_TOKEN || '';
      if (adminToken.length < 16) return json(503, { error: 'Set the PRY_ADMIN_TOKEN environment variable (16 or more characters) and redeploy.' });
      try {
        const kv = upstashKV({
          url: env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token: env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN, fetchImpl,
        });
        const blobs = vercelBlobs(sdk ?? await import('@vercel/blob'));
        const mb = Number(env.PRY_ACCOUNT_CAP_MB);
        ready = createHandler({
          kv, blobs, config: {
            adminToken, name: env.PRY_ORG_NAME || 'Pry', signupOpen: env.PRY_SIGNUP !== 'closed',
            ...(/^https:\/\/[^/\s]+$/.test(env.PRY_PUBLIC_URL || '') ? { publicUrl: env.PRY_PUBLIC_URL } : {}), // your own domain, if the site has one
            ...(mb > 0 ? { accountCapBytes: mb * 2 ** 20 } : {}), trashDays: Number(env.PRY_TRASH_DAYS) || 30, putsPerDay: Number(env.PRY_PUTS_PER_DAY) || 100,
            selftest: () => selftest(kv, blobs),
          },
        });
      } catch (e) {
        return json(503, { error: String(e?.message || 'storage is not connected').slice(0, 200) });
      }
    }
    return ready(request, ctx);
  };
}

// The function Vercel calls. Vercel replaces x-forwarded-for with the real client address, so the first entry is
// safe to use for rate limiting; the core itself never reads headers for that (ruling R6).
export function vercelEntry(env = process.env, deps) {
  const handle = buildHandler(env, deps);
  return async (req, res) => {
    try {
      const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
      await sendResponse(res, await handle(toRequest(req, 'https'), { ip }));
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"server error"}');
    }
  };
}
