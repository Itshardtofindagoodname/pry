import { createHash } from 'node:crypto';
import { memoryKV, memoryBlobs } from '../core/kv.js';
import { writeObjs, packHashes } from '../core/wire.js';

const DEFAULTS = { name: 'test', adminToken: 'deployer-token-0123456789', signupOpen: true, accountCapBytes: 500 * 2 ** 20, trashDays: 30 };
export const ADMIN_TOKEN = DEFAULTS.adminToken;
export const ZERO = '0'.repeat(64);
export const NOT_FOUND_BODY = '{"error":"not found"}';

// In-process server. The router (Task 10) is imported lazily so earlier tasks' tests run without it.
// call() resolves to the Response. The handler gets the client address as 2nd argument (R6: the adapter supplies it).
export function makeServer(config = {}) {
  const kv = memoryKV();
  const blobs = memoryBlobs();
  let h;
  const handler = async (req, ctx) => {
    h ??= (await import('../core/router.js')).createHandler({ kv, blobs, config: { ...DEFAULTS, ...config } });
    return h(req, ctx);
  };
  async function call(method, path, { token, body, headers = {}, ip = '203.0.113.1' } = {}) {
    const h2 = new Headers(headers);
    if (token) h2.set('authorization', 'Bearer ' + token);
    if (method !== 'GET' && method !== 'HEAD' && !h2.has('x-pry')) h2.set('x-pry', '1');
    let payload;
    if (body instanceof Uint8Array) payload = body;
    else if (body !== undefined) { payload = JSON.stringify(body); h2.set('content-type', 'application/json'); }
    return handler(new Request('https://pry.test' + path, { method, headers: h2, body: payload }), { ip });
  }
  let n = 0;
  // Signs a user up from a fresh address (the sign-up limiter is per ip) and returns the token.
  async function signup(name) {
    n++;
    const res = await call('POST', '/api/signup', { body: { name }, ip: `198.51.${n >> 8}.${n & 255}` });
    if (res.status !== 200) throw new Error(`signup ${name}: ${res.status} ${await res.text()}`);
    return (await res.json()).token;
  }
  // call + JSON body (or text when not JSON).
  async function j(method, path, opts) {
    const res = await call(method, path, opts);
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, text, headers: res.headers };
  }
  return { handler, kv, blobs, call, signup, j };
}

export const sha = (b) => createHash('sha256').update(b).digest('hex');

// Builds objects for a tiny history. files: {path: string|Uint8Array|[chunk, chunk...]}. Returns {objs, commit}.
export function snapshot(files, { parents = [], msg = 'm', time = 1, author = 'a' } = {}) {
  const objs = [];
  const add = (data) => { const b = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data); const h = sha(b); objs.push({ hash: h, data: b }); return h; };
  const root = { d: {}, f: {} };
  for (const [p, content] of Object.entries(files)) {
    const parts = p.split('/');
    let dir = root;
    for (const seg of parts.slice(0, -1)) dir = dir.d[seg] ??= { d: {}, f: {} };
    const chunks = Array.isArray(content) ? content : [content];
    dir.f[parts.at(-1)] = { c: chunks.map(add), s: chunks.reduce((s, x) => s + Buffer.from(x).length, 0) };
  }
  const writeTree = (t) => add(JSON.stringify({
    d: Object.keys(t.d).sort().map((n) => ({ n, h: writeTree(t.d[n]) })),
    f: Object.keys(t.f).sort().map((n) => ({ n, m: 420, s: t.f[n].s, c: t.f[n].c })),
  }));
  const tree = writeTree(root);
  const commit = add(JSON.stringify({ tree, parents, author, time, msg }));
  return { objs, commit };
}

// Pushes a snapshot to repoPath over HTTP (put + ref) and returns the commit id.
export async function push(srv, token, repoPath, snap, { lane = 'main', old = ZERO } = {}) {
  const base = `/api/r/${repoPath}/-`;
  const put = await srv.call('POST', base + '/put', { token, body: new Uint8Array(writeObjs(snap.objs)) });
  if (put.status !== 200) throw new Error('put ' + put.status + ' ' + (await put.text()));
  const ref = await srv.call('POST', base + '/ref', { token, body: { kind: 'lanes', name: lane, old, new: snap.commit, force: false } });
  if (ref.status !== 200) throw new Error('ref ' + ref.status + ' ' + (await ref.text()));
  return snap.commit;
}

export { packHashes, writeObjs };
