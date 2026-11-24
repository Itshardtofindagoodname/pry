// Starter .pryabout details, ported from internal/about/about.go so the free server detects exactly the
// same description and tech tags as a pry server. Detection is just file hints: marker files, package
// dependencies, file extensions and the first prose line of the README. No AI, no network.
import { NotFound } from './objects.js';
import { parseCommit, parseTree } from './refs.js';

const MARKERS = {
  'go.mod': 'go', 'Cargo.toml': 'rust', 'pyproject.toml': 'python', 'requirements.txt': 'python', 'setup.py': 'python',
  'pom.xml': 'java', 'build.gradle': 'java', 'build.gradle.kts': 'kotlin', 'pubspec.yaml': 'flutter', 'Gemfile': 'ruby',
  'composer.json': 'php', 'Dockerfile': 'docker', 'docker-compose.yml': 'docker', 'tsconfig.json': 'typescript', 'package.json': 'node',
};
const DEPS = {
  react: 'react', vue: 'vue', svelte: 'svelte', next: 'nextjs', vite: 'vite', express: 'express', esbuild: 'esbuild',
  tailwindcss: 'tailwind', electron: 'electron', expo: 'expo', 'react-native': 'react-native', astro: 'astro',
};
const EXTS = {
  '.go': 'go', '.rs': 'rust', '.py': 'python', '.js': 'javascript', '.ts': 'typescript', '.java': 'java',
  '.kt': 'kotlin', '.rb': 'ruby', '.php': 'php', '.c': 'c', '.cpp': 'c++', '.cs': 'c#', '.swift': 'swift', '.dart': 'dart', '.html': 'html', '.css': 'css',
};
export const ABOUT_HEADER = '# .pryabout - what this project is. Shown on the project page (local and deployed). Edit here or on the web.\n';

const ext = (p) => {
  const i = p.lastIndexOf('.');
  return i <= p.lastIndexOf('/') ? '' : p.slice(i).toLowerCase();
};

export function oneLine(s) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (s.length > 300) {
    s = s.slice(0, 300);
    const i = s.lastIndexOf(' ');
    if (i > 200) s = s.slice(0, i);
    s += '…';
  }
  return s;
}

// Parse a .pryabout text into its description and tech tags.
export function parseAbout(text) {
  const out = { description: '', tech: [] };
  if (text == null) return out;
  const seen = new Set();
  for (const line of String(text).split('\n')) {
    const m = /^([^:]+):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    if (key === 'description') out.description = oneLine(m[2]);
    else if (key === 'tech') {
      for (const t of m[2].split(',')) {
        const v = t.trim().toLowerCase();
        if (v && !seen.has(v)) { seen.add(v); out.tech.push(v); }
      }
    }
  }
  return out;
}

async function fromReadme(present, read) {
  for (const f of ['README.md', 'readme.md', 'README', 'README.txt']) {
    if (!present.has(f)) continue;
    let b;
    try { b = await read(f); } catch { continue; }
    for (let l of String(b).split('\n')) {
      l = l.trim();
      if (l.length > 20 && !'#![<>`|-=*_'.includes(l[0])) return l;
    }
  }
  return '';
}

// Detect works out a description and tech tags from paths and a reader. The reader may be async.
export async function detectAbout(paths, read) {
  const present = new Set(paths);
  const tags = new Set();
  for (const [f, t] of Object.entries(MARKERS)) if (present.has(f)) tags.add(t);

  let desc = '';
  if (present.has('package.json')) {
    try {
      const p = JSON.parse(await read('package.json'));
      if (p && typeof p === 'object') {
        if (typeof p.description === 'string') desc = p.description;
        for (const m of [p.dependencies, p.devDependencies]) {
          if (!m || typeof m !== 'object') continue;
          for (const d of Object.keys(m)) if (DEPS[d]) tags.add(DEPS[d]);
        }
      }
    } catch { /* not valid JSON: the marker tag still counts */ }
  }
  if (!desc) {
    for (const f of ['Cargo.toml', 'pyproject.toml']) {
      if (!present.has(f)) continue;
      try {
        const m = /^description\s*=\s*"([^"]+)"/m.exec(String(await read(f)));
        if (m) { desc = m[1]; break; }
      } catch { /* try the next one */ }
    }
  }

  const count = new Map();
  for (const p of paths) {
    const t = EXTS[ext(p)];
    if (t) count.set(t, (count.get(t) ?? 0) + 1);
  }
  const top = [...count.keys()].sort((a, b) => count.get(b) - count.get(a) || (a < b ? -1 : a > b ? 1 : 0));
  if (top.length) tags.add(top[0]);
  if (!desc) desc = await fromReadme(present, read); // an unreadable README just leaves it empty
  return { description: oneLine(desc), tech: [...tags].sort() };
}

// Build the starter text for `pry init` (kept here so the CLI and the server agree on the shape).
export function generateAbout(description, tech, name = '') {
  let d = oneLine(description);
  if (!d) d = name + (tech.length ? ': a ' + tech.slice(0, 3).join(', ') + ' project' : '');
  return ABOUT_HEADER + 'description: ' + d + '\ntech: ' + tech.join(', ') + '\n';
}

// The `.pryabout` at the root of one moment, or null when there is none (or it cannot be read).
export async function aboutAt(objects, repoId, tip) {
  try {
    const rd = objects.reader(repoId);
    const cm = parseCommit((await rd.get([tip]))[0].data);
    const t = parseTree((await rd.get([cm.tree]))[0].data);
    const f = t.f.find((e) => e.n === '.pryabout');
    if (!f) return null;
    const chunks = [];
    let size = 0;
    for (const h of f.c) {
      const b = (await rd.get([h]))[0].data;
      size += b.length;
      if (size > 64 * 1024) return null; // not a real .pryabout
      chunks.push(b);
    }
    const a = parseAbout(new TextDecoder().decode(concat(chunks)));
    return a.description || a.tech.length ? a : null;
  } catch { return null; }
}

export function concat(chunks) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

// Read a file entry's text, for detection that needs file contents (package.json, README, ...).
export async function readEntry(r, e, max = 2 ** 20) {
  if (e.s > max) throw new NotFound('file too large to inspect');
  const parts = [];
  for (const h of e.c) parts.push(await r.obj(h));
  return new TextDecoder().decode(concat(parts));
}
