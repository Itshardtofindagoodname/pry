// Account endpoints. Shapes follow hPing/hMe/hLogin/hLogout/hRotate in internal/hub/hub.go.
import { HttpError } from '../errors.js';
import { json } from './json.js';

export const REV = '2026-11-06.steady'; // which build is running (the deployment's ping shows it)
const MAX_AGE = 365 * 86400; // signed in for a year: a token never expires on its own, and the browser keeps up
const str = (v, what) => { if (typeof v !== 'string') throw new HttpError(400, `${what} is required`); return v; };
const role = (p) => (p.deployer ? 'deployer' : 'member');

function cookie(c, value, maxAge) {
  const secure = c.url.protocol === 'https:' ? '; Secure' : '';
  return `pry_token=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

// What this server can do; the web app offers only these. Grows as the free server learns more of the local server's features.
export const FEATURES = ['browse', 'folders', 'settings', 'lanes', 'compare', 'pulls', 'issues', 'forks', 'edit', 'archive', 'blame', 'work'];

export async function ping(c) {
  return { pry: 1, mode: 'org', name: String(c.config.name), rev: REV, free: 1, maxBody: c.config.maxBody, signup: await c.accounts.isSignupOpen(), features: FEATURES };
}

// The site's look is its owner's choice: the first account made here. Found once, then remembered under config:owner.
async function siteLook(c) {
  let owner = (await c.kv.get('config:owner'))?.value;
  if (!owner) {
    let best = null;
    for (const key of await c.kv.list('user:')) {
      const u = (await c.kv.get(key))?.value;
      if (u && !u.disabled && (!best || (u.created || 0) < best.created)) best = { name: u.name, created: u.created || 0 };
    }
    if (!best) return null;
    owner = best.name;
    await c.kv.put('config:owner', owner, { ifVersion: null }).catch(() => {}); // someone else may have stored it first: fine
  }
  const p = (await c.kv.get('profile:' + String(owner).toLowerCase()))?.value;
  return p && (p.theme || p.surface) ? { theme: p.theme, surface: p.surface } : null;
}

export async function me(c) {
  const p = c.principal;
  // whether your whole account is public or private: a project can only be public if everything above it is
  const space = p && !p.deployer ? ((await c.nodes.getChain(p.name).catch(() => null))?.[0]?.visibility ?? null) : null;
  const look = await siteLook(c).catch(() => null);
  return { mode: 'org', user: p ? { name: p.name, role: role(p) } : null, org: { name: String(c.config.name), ...(look ? { look } : {}) }, ...(space ? { space } : {}) };
}

export async function signup(c) {
  const { name } = await c.json();
  return c.accounts.signup(str(name, 'name'), c.ip); // also creates the personal space (onSignup)
}

export async function login(c) {
  const { token } = await c.json(4096);
  const t = str(token, 'token').trim();
  const p = t ? await c.accounts.authenticate(t, c.ip) : null;
  if (!p) throw new HttpError(401, "that token isn't valid");
  return json(200, { name: p.name, role: role(p) }, { 'set-cookie': cookie(c, encodeURIComponent(t), MAX_AGE) });
}

export async function logout(c) {
  return json(200, { ok: true }, { 'set-cookie': cookie(c, '', 0) });
}

export async function rotate(c) {
  const user = c.params.user;
  if (!c.principal.deployer && c.principal.name.toLowerCase() !== user.toLowerCase()) throw new HttpError(403, 'you can only rotate your own token');
  return { name: user, token: await c.accounts.rotate(user) };
}

export async function adminSignup(c) {
  const { open } = await c.json();
  if (typeof open !== 'boolean') throw new HttpError(400, 'open must be true or false');
  await c.accounts.setSignupOpen(open);
  return { open };
}

export async function adminDisabled(c) {
  const { disabled } = await c.json();
  if (typeof disabled !== 'boolean') throw new HttpError(400, 'disabled must be true or false');
  await c.accounts.setDisabled(c.params.user, disabled);
  return { name: c.params.user, disabled };
}

// Lets the deployer check the storage after deploying. Adapters that have nothing to check just say so.
export async function adminSelftest(c) {
  return typeof c.config.selftest === 'function' ? c.config.selftest() : { ok: true, checks: [] };
}
