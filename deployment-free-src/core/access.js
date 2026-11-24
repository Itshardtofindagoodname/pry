// The single access decision. Pure: no I/O. Every handler calls this before touching data.
export const LEVELS = { none: 0, read: 1, write: 2, admin: 3 };
const NAMES = ['none', 'read', 'write', 'admin'];

export const maxLevel = (a, b) => (LEVELS[a] >= LEVELS[b] ? a : b);

const lc = (s) => (typeof s === 'string' ? s.toLowerCase() : '');

// Own-property lookup only ("constructor" and "__proto__" are legal user names); junk roles count as none (fail closed).
function roleOf(people, who) {
  if (!people || typeof people !== 'object') return 'none';
  for (const k of Object.keys(people)) {
    if (lc(k) === who) { const r = people[k]; return r === 'read' || r === 'write' || r === 'admin' ? r : 'none'; }
  }
  return 'none';
}

// chain: root folder ... target. principal: {name} | null. The deployer has no special case here.
export function effectiveAccess(principal, chain) {
  if (!Array.isArray(chain) || chain.length === 0 || chain.some((x) => !x || typeof x !== 'object')) return 'none';
  const who = principal && typeof principal.name === 'string' ? lc(principal.name) : '';
  const last = chain.length - 1;

  let top = false; // rule 1 or 2 applies
  let eff = 'private'; // effective visibility walking down; only an explicit public/private changes it
  let publicOk = true; // false once any ancestor is effectively private
  chain.forEach((node, i) => {
    // Rule 1: owner of anything in the chain. Rule 2: admin on an ancestor folder (never the target itself).
    if (who && (lc(node.owner) === who || (i < last && roleOf(node.people, who) === 'admin'))) top = true;
    if (node.visibility === 'public' || node.visibility === 'private') eff = node.visibility;
    else if (node.visibility !== 'inherit') eff = 'private'; // unknown value: closed
    if (i < last && eff === 'private') publicOk = false;
  });
  if (top) return 'admin';

  // Rule 3: a private node shuts the door on members of ancestors (ancestor admins/owners returned above).
  let inherited = 'none';
  for (const node of chain) {
    const own = who ? roleOf(node.people, who) : 'none';
    inherited = node.visibility === 'inherit' || node.visibility === 'public' ? maxLevel(inherited, own) : own;
  }

  // Rules 4 and 5: public read, only when the target is public and no ancestor is private.
  const pub = eff === 'public' && publicOk ? 'read' : 'none';
  return NAMES[Math.max(LEVELS[inherited], LEVELS[pub])];
}
