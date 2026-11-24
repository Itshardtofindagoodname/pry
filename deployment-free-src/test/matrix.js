// Permission matrix: ROUTES x personas x repo kinds, with expectations from declarative tables.
// Host-neutral: runMatrix(newServer) takes any factory returning {signup(name) -> token, j(method, path, {token, body})
// -> {status, text, data}} so Task 12 can run the same table against the real node adapter over HTTP.
import assert from 'node:assert/strict';
import { ROUTES } from '../core/router.js';
import { NOT_FOUND_BODY, ADMIN_TOKEN } from './helpers.js';

export const PERSONAS = ['null', 'stranger', 'reader', 'writer', 'admin', 'owner', 'deployer'];
const USER = { stranger: 'stranger', reader: 'reader', writer: 'writer', admin: 'boss', owner: 'owner' }; // 'admin' is a reserved name

// How each kind is built (people are granted where `grant` says) and its address.
export const KINDS = {
  publicRepo: { path: 'owner/pubrepo', addr: 'owner/pubrepo', steps: [['repos', { name: 'pubrepo', visibility: 'public' }]], grant: 'owner/pubrepo' },
  privateRepo: { path: 'owner/privrepo', addr: 'owner/privrepo', steps: [['repos', { name: 'privrepo', visibility: 'private' }]], grant: 'owner/privrepo' },
  inheritInPrivateFolder: { path: 'pf/app', addr: 'owner/app', steps: [['folders', { name: 'pf', visibility: 'private' }], ['repos', { parent: 'pf', name: 'app', visibility: 'inherit' }]], grant: 'pf' },
  privateInPublicFolder: { path: 'pubf/app', addr: 'owner/app', steps: [['folders', { name: 'pubf', visibility: 'public' }], ['repos', { parent: 'pubf', name: 'app', visibility: 'private' }]], grant: 'owner/app' },
};

const PRIVATE = { null: 'none', stranger: 'none', reader: 'read', writer: 'write', admin: 'admin', owner: 'admin', deployer: 'none' };
// Expected effective level of each persona on the repo of each kind. The deployer has no repo access of its own.
export const LEVEL = {
  publicRepo: { null: 'read', stranger: 'read', reader: 'read', writer: 'write', admin: 'admin', owner: 'admin', deployer: 'read' },
  privateRepo: PRIVATE,
  inheritInPrivateFolder: PRIVATE,
  privateInPublicFolder: PRIVATE,
};

// Routes whose handler adds a rule beyond the level gate: [route key] -> {persona: status}.
export const EXTRA = {
  'DELETE /api/node/*path': { admin: 403 }, // only the owner (of the item or a folder above) may delete
  'POST /api/node/*path/move': { admin: 403 }, // same ownership predicate
};
// Anyone who can read may look; writing a comment, a pull request or a fork needs an account.
for (const v of ['POST threads', 'PATCH threads/:n', 'POST threads/:n/comment', 'POST threads/:n/review', 'POST fork']) {
  const [m, verb] = v.split(' ');
  EXTRA[`${m} /api/r/:owner/:name/${verb}`] = { null: 401 };
  EXTRA[`${m} /api/r/*repo/-/${verb}`] = { null: 401 };
}
for (const p of ['/api/r/:owner/:name/fork', '/api/r/*repo/-/fork']) EXTRA[`POST ${p}`].deployer = 403; // the deployer has no projects of its own

const RANK = { none: 0, read: 1, write: 2, admin: 3 };
const key = (r) => `${r.method} ${r.pattern}`;

// What a persona must get on a route. Returns {status} | {body} | {allowed:true} | {notStatus:[...]}.
export function expect(route, kind, persona) {
  const extra = EXTRA[key(route)]?.[persona];
  if (route.auth === 'none') return { notStatus: [401, 403] };
  if (route.auth === 'user') return persona === 'null' ? { status: 401 } : { notStatus: [401] };
  if (route.auth === 'deployer') return persona === 'null' ? { status: 401 } : persona === 'deployer' ? { notStatus: [401, 403] } : { status: 403 };
  const L = LEVEL[kind][persona];
  if (L === 'none') return { body: NOT_FOUND_BODY, status: 404 };
  if (RANK[L] < RANK[route.min]) return persona === 'null' ? { status: 401 } : { status: 403, body: JSON.stringify({ error: `you need ${route.min} access` }) };
  if (extra) return { status: extra };
  return { allowed: true };
}

async function build(newServer, kind) {
  const s = newServer();
  const tok = { null: undefined, deployer: ADMIN_TOKEN };
  for (const p of Object.keys(USER)) tok[p] = await s.signup(USER[p]);
  const k = KINDS[kind];
  for (const [what, body] of k.steps) {
    const r = await s.j('POST', '/api/' + what, { token: tok.owner, body });
    assert.ok(r.status === 201, `setup ${kind}: ${r.status} ${r.text}`);
  }
  for (const [p, role] of [['reader', 'read'], ['writer', 'write'], ['admin', 'admin']]) {
    const r = await s.j('PUT', `/api/node/${k.grant}/people`, { token: tok.owner, body: { user: USER[p], role } });
    assert.equal(r.status, 200, `grant ${kind}: ${r.text}`);
  }
  return { s, tok };
}

function concrete(route, kind, persona) {
  const k = KINDS[kind];
  return route.pattern.replace(':owner/:name', k.addr).replace('*repo', k.path).replace('*path', k.path)
    .replace(':id', route.pattern.includes('moment') ? 'main' : 'f'.repeat(32)).replace(':user', USER[persona] ?? 'owner');
}

// Runs every cell. GET routes share one world per kind; state-changing routes get a fresh world per cell.
export async function runMatrix(newServer) {
  let cells = 0;
  for (const kind of Object.keys(KINDS)) {
    const shared = await build(newServer, kind);
    for (const route of ROUTES) {
      if (route.auth !== 'level' && kind !== 'publicRepo') continue; // not repo-dependent: one kind is enough
      for (const persona of PERSONAS) {
        const path = concrete(route, kind, persona);
        if (!path) continue;
        const { s, tok } = route.method === 'GET' ? shared : await build(newServer, kind);
        const r = await s.j(route.method, path, { token: tok[persona], body: route.method === 'GET' ? undefined : {} });
        const e = expect(route, kind, persona);
        const where = `${key(route)} as ${persona} on ${kind}: got ${r.status} ${r.text.slice(0, 120)}`;
        if (e.status !== undefined) assert.equal(r.status, e.status, where);
        if (e.body !== undefined) assert.equal(r.text, e.body, where);
        if (e.notStatus) assert.ok(!e.notStatus.includes(r.status), where);
        if (e.allowed) assert.ok(r.status !== 401 && r.status !== 403 && r.text !== NOT_FOUND_BODY, where);
        cells++;
      }
    }
  }
  return cells;
}
