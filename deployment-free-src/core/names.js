// Name rules shared by users, folders and repos. Comparison key = lowercase.
export class NameError extends Error {
  constructor(message) { super(message); this.name = 'NameError'; this.status = 400; }
}

export const RESERVED = new Set(['api', 'r', '-', 'admin', 'login', 'signup', 'settings', 'static', 'assets', 'docs', 'trash']);

// Same as nameRe in internal/hub/hub.go; ASCII only, so no look-alikes. A trailing dot is also refused (Windows/path trouble).
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SEGMENTS = 8;

// Returns the lowercase comparison key. Reserved words only apply to a top-level name (R2).
export function validName(s, { top = false } = {}) {
  if (typeof s !== 'string' || !NAME_RE.test(s) || s.endsWith('.')) throw new NameError('invalid name');
  const key = s.toLowerCase();
  if (top && RESERVED.has(key)) throw new NameError('reserved name');
  return key;
}

// Splits "a/b/c" into validated segments (original case). No decoding is done, so "%2e%2e" is simply an invalid name.
export function parseAddress(path) {
  if (typeof path !== 'string') throw new NameError('invalid address');
  const segs = path.split('/');
  if (segs.length > MAX_SEGMENTS) throw new NameError('address too deep');
  segs.forEach((s, i) => validName(s, { top: i === 0 }));
  return segs;
}
