// Builds ../deployment-free: the folder you drag onto Netlify (or import into Vercel). Everything the server needs is
// bundled into single files, so the host has nothing to install or build.
//   1. run `npm run build` in ../web-src first (it puts the web app into ../deployment-free)
//   2. run `npm run build` here (it adds the server bundles and the host settings)
import { build } from '../web-src/node_modules/esbuild/lib/main.js';
import { copyFileSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';

const out = '../deployment-free';
if (!existsSync(`${out}/index.html`)) throw new Error('the web app is missing: run `npm run build` in web-src first');

// a clean slate for everything this script writes (the web app files are left alone)
for (const p of ['netlify', 'api', 'README.txt', 'package.json', 'vercel.json', 'netlify.toml', '_headers', '_redirects']) rmSync(`${out}/${p}`, { recursive: true, force: true });

// the app's own page travels inside the functions: a shared link opens the app with that page's preview tags in its head (core/seo.js)
const shell = readFileSync(`${out}/index.html`, 'utf8');
const common = {
  define: { __PRY_SHELL__: JSON.stringify(shell) },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none', logLevel: 'warning',
  loader: { '.wasm': 'binary', '.woff': 'binary' }, // the share-image engine and its fonts travel inside the function (core/card-assets.js)
  // a few packages still call require(); this gives them one
  banner: { js: "import { createRequire as __pryRequire } from 'node:module'; const require = __pryRequire(import.meta.url);" },
};
await build({ ...common, entryPoints: ['adapters/netlify/function.js'], outfile: `${out}/netlify/functions/api.mjs` });
await build({ ...common, entryPoints: ['adapters/vercel/function.js'], outfile: `${out}/api/index.js` });
for (const f of readdirSync('deploy-files')) copyFileSync(`deploy-files/${f}`, `${out}/${f}`);
console.log('built the deployable folder:', out);
