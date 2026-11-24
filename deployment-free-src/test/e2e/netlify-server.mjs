// The real Netlify entry point (adapters/netlify/handler.js) over a faithful stand-in for Netlify Blobs, behind a plain
// HTTP server. The end-to-end tests run the real `pry` program against it.
import http from 'node:http';
import { buildNetlifyHandler } from '../../adapters/netlify/handler.js';
import { toRequest, sendResponse } from '../../adapters/node.js';
import { fakeNetlify } from '../fakes-netlify.js';

const handle = buildNetlifyHandler({ PRY_ADMIN_TOKEN: process.env.PRY_ADMIN_TOKEN, PRY_ORG_NAME: 'E2E' }, { getStore: fakeNetlify().getStore });
http.createServer(async (req, res) => {
  try { await sendResponse(res, await handle(toRequest(req, 'https'), { ip: req.socket.remoteAddress || '' })); } catch { res.writeHead(500); res.end(); }
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('pry (netlify entry, fake storage) on http://127.0.0.1:' + process.env.PORT));
