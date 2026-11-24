// Local Node server for the deployment-free core: used by the end-to-end tests and handy for trying it on your own
// computer. shortcut: storage is in memory and vanishes when the process stops; real deployments use adapters/vercel.
import http from 'node:http';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../core/router.js';
import { memoryKV, memoryBlobs } from '../core/kv.js';

// Turns a Node request into a Web Request. The URL uses the Host header the client sent (the core compares it with
// Origin for cookie requests), and the body is streamed, never buffered here: the core enforces the size caps.
export function toRequest(req, scheme = 'http') {
  const host = req.headers.host || 'localhost';
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  return new Request(`${scheme}://${host}${req.url}`, {
    method: req.method, headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half',
  });
}

export async function sendResponse(res, response) {
  const headers = {};
  for (const [k, v] of response.headers) headers[k] = k === 'set-cookie' ? response.headers.getSetCookie() : v;
  res.writeHead(response.status, headers);
  if (!response.body) return res.end();
  Readable.fromWeb(response.body).pipe(res);
}

const WEB = fileURLToPath(new URL('../../deployment-free/', import.meta.url)); // the ready-to-deploy folder
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.json': 'application/json' };
const PAGE_HEADERS = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// The web app: files from ../web, and index.html for any other page address (the app routes by #hash anyway).
async function sendPage(req, res) {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { rel = '/'; }
  let file = normalize(join(WEB, rel));
  if (!file.startsWith(WEB.replace(/[\\/]$/, '') + sep) && file !== WEB) file = join(WEB, 'index.html'); // never leave ../web
  let body;
  try { body = await readFile(file); } catch { file = join(WEB, 'index.html'); try { body = await readFile(file); } catch { res.writeHead(404); return res.end('not found'); } }
  res.writeHead(200, { ...PAGE_HEADERS, 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
  res.end(body);
}

export function serve({ port = 0, host = '127.0.0.1', config = {} } = {}) {
  const handler = createHandler({ kv: memoryKV(), blobs: memoryBlobs(), config });
  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url.startsWith('/api/') && !/^\/(robots\.txt|sitemap\.xml|llms\.txt|p\/|u\/)/.test(req.url)) return await sendPage(req, res);
      await sendResponse(res, await handler(toRequest(req), { ip: req.socket.remoteAddress || 'unknown' }));
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"server error"}');
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    const url = `http://${host}:${server.address().port}`;
    resolve({ server, url, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const adminToken = process.env.PRY_ADMIN_TOKEN;
  if (!adminToken || adminToken.length < 16) { console.error('Set PRY_ADMIN_TOKEN to a secret of 16 or more characters.'); process.exit(1); }
  const { url } = await serve({
    port: Number(process.env.PORT || 8787),
    config: { adminToken, name: process.env.PRY_ORG_NAME || 'Pry', signupOpen: process.env.PRY_SIGNUP !== 'closed' },
  });
  console.log(`pry (free edition) on ${url}  — storage is in memory and is lost when this stops`);
}
