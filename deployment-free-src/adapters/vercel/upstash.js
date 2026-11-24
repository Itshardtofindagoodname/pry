// KV on Upstash Redis (the free "Upstash for Redis" from the Vercel Marketplace), over its REST API.
// Each key holds "<version>|<json>". Compare-and-swap is ONE Lua script, so a check and its write can't be split
// (the REST API has no WATCH). Reads never write. Keys under rl: expire by themselves so rate-limit counters
// don't pile up.
import { ConflictError } from '../../core/kv.js';

const CAS = `
local cur = redis.call('GET', KEYS[1])
local mode = ARGV[1]
if mode == 'absent' then
  if cur then return 0 end
elseif mode == 'ver' then
  if not cur then return 0 end
  local want = ARGV[2] .. '|'
  if string.sub(cur, 1, #want) ~= want then return 0 end
end
if ARGV[4] == 'del' then
  redis.call('DEL', KEYS[1])
elseif tonumber(ARGV[5]) > 0 then
  redis.call('SET', KEYS[1], ARGV[3], 'EX', tonumber(ARGV[5]))
else
  redis.call('SET', KEYS[1], ARGV[3])
end
return 1`;

const TTL_PREFIXES = { 'rl:': 3600, 'pl:': 172800 }; // key prefix -> seconds
const ttlFor = (key) => { for (const [p, s] of Object.entries(TTL_PREFIXES)) if (key.startsWith(p)) return s; return 0; };

import { limiter, retrying } from '../retry.js';

const gate = limiter(8);
const READS = new Set(['GET', 'MGET', 'KEYS', 'SCAN']); // safe to repeat; writes are checked by their own version

export function upstashKV({ url, token, fetchImpl = fetch, retry = {} }) {
  if (!url || !token) throw new Error('Redis is not connected: KV_REST_API_URL and KV_REST_API_TOKEN are missing');
  if (!/^https:\/\//.test(url)) throw new Error('the Redis address must start with https://');
  const base = url.replace(/\/+$/, '');

  const cmd = (args) => gate(() => retrying(() => once(args), READS.has(args[0]) ? retry : { ...retry, tries: 1 }));
  async function once(args) {
    const res = await fetchImpl(base, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(args), redirect: 'error' });
    let out;
    try { out = await res.json(); } catch { out = {}; }
    if (!res.ok || out.error) throw new Error(`redis ${args[0]} failed (${res.status})`); // never echo the reply: it may name keys
    return out.result;
  }

  const split = (raw) => {
    if (raw === null || raw === undefined) return null;
    const i = raw.indexOf('|');
    if (i < 1) throw new Error('corrupt stored value');
    return { version: raw.slice(0, i), value: JSON.parse(raw.slice(i + 1)) };
  };
  const newVersion = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const check = (key) => { if (typeof key !== 'string' || !key || key.length > 512) throw new TypeError('bad key'); };

  async function write(key, raw, ifVersion, del) {
    check(key);
    const mode = ifVersion === undefined ? 'any' : ifVersion === null ? 'absent' : 'ver';
    const ok = await cmd(['EVAL', CAS, '1', key, mode, ifVersion ?? '', raw, del ? 'del' : 'set', String(ttlFor(key))]);
    if (ok !== 1) throw new ConflictError();
  }

  return {
    async get(key) { check(key); return split(await cmd(['GET', key])); },
    async getMany(keys) {
      if (!keys.length) return [];
      keys.forEach(check);
      return (await cmd(['MGET', ...keys])).map(split);
    },
    async put(key, value, { ifVersion } = {}) {
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError('value is not JSON');
      const version = newVersion();
      await write(key, `${version}|${json}`, ifVersion, false);
      return version;
    },
    async delete(key, { ifVersion } = {}) {
      // a missing key is fine unless a version was demanded
      if (ifVersion === undefined) { check(key); await cmd(['DEL', key]); return; }
      await write(key, '', ifVersion, true);
    },
    async list(prefix) {
      const match = prefix.replace(/[\\*?[\]]/g, (c) => '\\' + c) + '*';
      const out = [];
      let cursor = '0';
      for (let i = 0; i < 200; i++) { // shortcut: capped scan, fine for the few thousand keys a free plan holds
        const [next, keys] = await cmd(['SCAN', cursor, 'MATCH', match, 'COUNT', '500']);
        out.push(...keys);
        cursor = next;
        if (cursor === '0') break;
      }
      return [...new Set(out)].sort();
    },
  };
}
