import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConflictError } from './kv.js';
import { validName, NameError } from './names.js';

export class AccountError extends Error {
  constructor(status, message) { super(message); this.name = 'AccountError'; this.status = status; }
}
export class RateLimitError extends AccountError { constructor() { super(429, 'too many requests, try again in a minute'); this.name = 'RateLimitError'; } }
export class SignupClosedError extends AccountError { constructor() { super(403, 'sign-up is closed'); this.name = 'SignupClosedError'; } }
export class NameTakenError extends AccountError { constructor() { super(409, 'that name is taken'); this.name = 'NameTakenError'; } }

const WINDOW_MS = 60_000;
const SIGNUP_LIMIT = 5; // sign-ups per ip per window
const AUTH_FAIL_LIMIT = 10; // failed authentications per ip per window
const MAX_TOKEN = 256;
const DEPLOYER = 'deployer';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest();
const eq = (a, b) => a.length === b.length && timingSafeEqual(a, b);
// Core never reads proxy headers (R6): the adapter supplies the address. Anything unparseable shares one bucket.
// IPv4-mapped IPv6 counts as the IPv4; other IPv6 addresses are bucketed by their /64 (one subscriber owns a whole /64).
function v4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
  return m.slice(1).map(Number);
}
function v6(s) {
  s = s.split('%')[0]; // zone id
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) { // embedded IPv4 -> two hextets
    const q = v4(tail[2]);
    if (!q) return null;
    s = tail[1] + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (p) => (p === '' ? [] : p.split(':'));
  const head = part(halves[0]);
  const rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}
export function ipKey(ip) {
  if (typeof ip !== 'string' || ip.length > 64) return 'unknown';
  const a = v4(ip);
  if (a) return a.join('.');
  if (!ip.includes(':')) return 'unknown';
  const g = v6(ip);
  if (!g) return 'unknown';
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  return g.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';
}

// Tokens are only ever held in memory here: KV gets the SHA-256 hash, never the token.
export function createAccounts(kv, { adminToken, signupOpen = true, now = Date.now, onSignup = async () => {} } = {}) {
  if (adminToken !== undefined && (typeof adminToken !== 'string' || adminToken.length < 16)) {
    throw new Error('adminToken must be a string of at least 16 characters');
  }
  const adminHash = adminToken === undefined ? null : sha(adminToken);

  // Fixed-window counter in one KV doc per (kind, ip): {start, n}.
  async function bump(kind, ip) {
    const key = `rl:${kind}:${ipKey(ip)}`;
    for (let i = 0; i < 5; i++) {
      const t = now();
      const cur = await kv.get(key);
      const live = cur && t - cur.value.start < WINDOW_MS;
      const next = live ? { start: cur.value.start, n: cur.value.n + 1 } : { start: t, n: 1 };
      try {
        await kv.put(key, next, { ifVersion: cur ? cur.version : null });
        return next;
      } catch (e) { if (!(e instanceof ConflictError)) throw e; }
    }
    throw new RateLimitError(); // constant contention on one ip's counter: fail closed
  }
  // Undo one reservation made by bump (only inside the same window). Best effort: a failure here just leaves the count higher.
  async function release(kind, ip, start) {
    const key = `rl:${kind}:${ipKey(ip)}`;
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get(key);
      if (!cur || cur.value.start !== start || cur.value.n < 1) return;
      try { await kv.put(key, { start, n: cur.value.n - 1 }, { ifVersion: cur.version }); return; } catch (e) { if (!(e instanceof ConflictError)) throw e; }
    }
  }

  async function isSignupOpen() {
    const cur = await kv.get('config:signup');
    return cur ? cur.value === true : signupOpen === true;
  }

  // Compare-and-swap edit of a user doc, retrying on conflict.
  async function editUser(name, fn) {
    const key = 'user:' + validName(name, { top: true });
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get(key);
      if (!cur) throw new AccountError(404, 'no such user');
      try { return { key, user: cur.value, version: await kv.put(key, fn(cur.value), { ifVersion: cur.version }) }; } catch (e) { if (!(e instanceof ConflictError)) throw e; }
    }
    throw new AccountError(409, 'busy, try again');
  }

  const newToken = () => randomBytes(32).toString('base64url');

  return {
    isSignupOpen,
    async setSignupOpen(open) { await kv.put('config:signup', open === true); },

    async signup(name, ip) {
      if (!(await isSignupOpen())) throw new SignupClosedError();
      if ((await bump('signup', ip)).n > SIGNUP_LIMIT) throw new RateLimitError();
      const lower = validName(name, { top: true });
      if (lower === DEPLOYER) throw new NameError('reserved name'); // would be confused with the deployer principal
      const token = newToken();
      const hash = sha(token).toString('hex');
      try {
        await kv.put('user:' + lower, { name, hash, created: now(), disabled: false }, { ifVersion: null });
      } catch (e) { throw e instanceof ConflictError ? new NameTakenError() : e; }
      try {
        await kv.put('tokenidx:' + hash, lower);
        await onSignup(name);
      } catch (e) {
        await kv.delete('tokenidx:' + hash).catch(() => {});
        await kv.delete('user:' + lower).catch(() => {});
        throw e;
      }
      return { name, token };
    },

    // Returns {name, deployer, disabled:false} or null. Disabled users get null, same as a wrong token.
    // A valid user token (256-bit random) is read-only and never rate limited. The limiter guards the human-chosen
    // deployer token: anything that is not a user token must win a slot BEFORE it is compared to the deployer hash.
    async authenticate(token, ip) {
      if (typeof token !== 'string' || token === '') return null; // anonymous: not an attempt
      const h = token.length > MAX_TOKEN ? null : sha(token);
      if (h) {
        const idx = await kv.get('tokenidx:' + h.toString('hex'));
        const u = idx && typeof idx.value === 'string' ? await kv.get('user:' + idx.value) : null;
        if (u && typeof u.value.hash === 'string' && eq(Buffer.from(u.value.hash, 'hex'), h)) {
          if (!u.value.disabled) return { name: u.value.name, deployer: false, disabled: false };
          const slot = await bump('auth', ip); // a disabled user's token counts as a failure, so it cannot be used for probing
          if (slot.n > AUTH_FAIL_LIMIT) throw new RateLimitError();
          return null;
        }
      }
      const slot = await bump('auth', ip);
      if (slot.n > AUTH_FAIL_LIMIT) throw new RateLimitError(); // never compare once refused
      if (h && adminHash && eq(h, adminHash)) {
        await release('auth', ip, slot.start);
        return { name: DEPLOYER, deployer: true, disabled: false };
      }
      return null; // the failed slot stays consumed
    },

    async rotate(name) {
      const token = newToken();
      const hash = sha(token).toString('hex');
      const lower = validName(name, { top: true });
      await kv.put('tokenidx:' + hash, lower);
      let old;
      try {
        ({ user: old } = await editUser(name, (u) => ({ ...u, hash })));
      } catch (e) { await kv.delete('tokenidx:' + hash).catch(() => {}); throw e; }
      await kv.delete('tokenidx:' + old.hash).catch(() => {}); // authenticate also checks user.hash, so a leftover entry is harmless
      return token;
    },

    async setDisabled(name, disabled) { await editUser(name, (u) => ({ ...u, disabled: disabled === true })); },
  };
}
