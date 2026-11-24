// The real Vercel entry point (adapters/vercel/handler.js) over faithful stand-ins for Upstash Redis and Vercel Blob,
// behind a plain HTTP server. The end-to-end tests run the real `pry` program against this to exercise the exact code
// that runs on Vercel, apart from the two storage services themselves.
import http from 'node:http';
import { vercelEntry } from '../../adapters/vercel/handler.js';
import { fakeUpstash, fakeSdk } from '../fakes.js';

const up = fakeUpstash();
const entry = vercelEntry(
  { PRY_ADMIN_TOKEN: process.env.PRY_ADMIN_TOKEN, KV_REST_API_URL: 'https://redis.example', KV_REST_API_TOKEN: 'tok', PRY_ORG_NAME: 'E2E' },
  { sdk: fakeSdk(), fetchImpl: up.fetchImpl },
);
const server = http.createServer(entry);
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('pry (vercel entry, fake storage) on http://127.0.0.1:' + process.env.PORT));
