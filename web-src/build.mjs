import { build } from 'esbuild';
import { mkdirSync, writeFileSync, copyFileSync, rmSync, readdirSync, cpSync } from 'node:fs';

const out = '../internal/hub/web';
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Split into the app itself and separate downloads for what most visits never open: the code editor, the docs.
const res = await build({
  entryPoints: { app: 'src/main.js' },
  bundle: true, minify: !process.env.NOMIN, format: 'esm', splitting: true, target: 'es2020', legalComments: 'none',
  outdir: out, entryNames: '[name]', chunkNames: 'chunks/[name]-[hash]', metafile: true, logLevel: 'info',
  loader: { '.css': 'css', '.md': 'text' }, // the docs screen bundles the three guides
  external: ['/fonts/*', '/pry-glyph.png'], // served at runtime from the same origin
});

// logo, favicon and the Fraunces, Hanken Grotesk and JetBrains Mono font files ship inside the binary: the app never touches a CDN
copyFileSync('../icons/pry-glyph.png', out + '/pry-glyph.png');
copyFileSync('../icons/pry-app-64.png', out + '/favicon.png');
copyFileSync('../icons/pry-app.png', out + '/pry-app.png');
copyFileSync('../icons/pry-share.png', out + '/pry-share.png');
mkdirSync(out + '/fonts', { recursive: true });
for (const f of readdirSync('../cmd/pry-setup/ui/fonts')) copyFileSync('../cmd/pry-setup/ui/fonts/' + f, out + '/fonts/' + f);

// Search and answer engines read this page first: keep it fast, descriptive and honest. The same facts are in the JSON-LD
// (schema.org) block and, for crawlers that do not run JavaScript, in the <noscript> text. The app sets the address-based
// tags (canonical, og:url, og:image) when it starts, because only the running site knows its own address.
const TITLE = 'Pry: version control that lives on your machine';
const DESC = 'Pry keeps every version of your projects, shares them from a server you own, and adds pull requests, issues, forks and a web editor. Free to run and free to host.';
const FAQ = [
  ['What is Pry?', 'Pry is version control that lives on your machine. It keeps every version of a project in a small hidden folder, shows all your projects on a web page, and can sync with a server you own so a team can share them, with pull requests, issues, forks, folders and editing in the browser.'],
  ['Is Pry free?', 'Pry runs free on your own computer. You can also host your own shared server for $0 on Netlify or Vercel while you stay inside their free plans. Those limits are set by the hosts and can change.'],
  ['How is Pry different from Git?', 'Pry is simpler. You save a moment instead of making a commit, a branch is called a lane, and one command sends all your projects and folders to your server. History is stored compressed and without duplicates.'],
  ['Do I need an account to use Pry?', 'Not on your own computer. To share projects you create an account on a Pry server, either one you host yourself or one that someone invites you to.'],
  ['How do I put my projects online for free?', 'Install pry, drag the ready-made deployment folder onto Netlify, then run pry connect with your site address and pry push. The Deployment guide in the docs lists every step in plain words.'],
  ['Can I keep projects private?', 'Yes. Every project starts private. You can make it public, or share it with chosen people or with a whole folder, and a private project looks like it does not exist to everyone else.'],
];
const bone = (w, h, extra = '') => `<span class="skel" style="display:block;width:${w};height:${h}${extra}"></span>`;
const SKELETON = `<header class="topbar"><div class="inner">${bone('96px', '30px')}<span class="spacer"></span>${bone('150px', '38px', ';border-radius:12px')}</div></header>
<main><div class="home sk"><aside class="home-aside">${bone('60px', '72px')}${bone('70%', '14px')}${bone('100%', '38px')}${bone('100%', '38px')}</aside>
<div class="home-main">${[0, 1, 2, 3].map(() => `<div class="sk-row">${bone('44px', '44px', ';border-radius:50%;flex:none')}<div class="col" style="gap:9px;flex:1">${bone('38%', '20px')}${bone('72%', '13px')}</div></div>`).join('')}</div></div></main>
<div class="dock-wrap"><div class="dock-anchor"><nav class="dock" aria-hidden="true">${[0, 1, 2, 3, 4].map(() => bone('46px', '46px', ';border-radius:12px')).join('')}</nav></div></div>`;
const ldjson = (o) => '<script type="application/ld+json">' + JSON.stringify(o).replace(/</g, '\u003c') + '</script>';
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
writeFileSync(out + '/index.html', `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(TITLE)}</title>
<meta name="description" content="${esc(DESC)}">
<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
<meta name="theme-color" content="#17513f">
<meta name="application-name" content="Pry">
<meta name="apple-mobile-web-app-title" content="Pry">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Pry">
<meta property="og:title" content="${esc(TITLE)}">
<meta property="og:description" content="${esc(DESC)}">
<meta property="og:image" content="/pry-share.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Pry: version control that lives on your machine">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="/pry-share.png">
<meta name="twitter:title" content="${esc(TITLE)}">
<meta name="twitter:description" content="${esc(DESC)}">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/pry-app.png">
<link rel="preload" href="/fonts/hanken-grotesk-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/fraunces-latin-500-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/app.css">
${ldjson({ '@context': 'https://schema.org', '@graph': [
  { '@type': 'WebSite', name: 'Pry', description: DESC, inLanguage: 'en' },
  { '@type': 'SoftwareApplication', name: 'Pry', description: DESC, applicationCategory: 'DeveloperApplication', operatingSystem: 'Windows, macOS, Linux', offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } },
  { '@type': 'FAQPage', mainEntity: FAQ.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
] })}
</head>
<body>
<div id="app">${SKELETON}</div>
<noscript>
<main style="max-width:760px;margin:40px auto;padding:0 20px;font:16px/1.6 system-ui,sans-serif">
<h1>Pry: ${esc(TITLE.split(': ')[1])}</h1>
<p>${esc(DESC)}</p>
<p>The web app needs JavaScript. These are the questions people ask most:</p>
${FAQ.map(([q, a]) => `<h2>${esc(q)}</h2><p>${esc(a)}</p>`).join('\n')}
<p><a href="/llms.txt">About this site</a> · <a href="/sitemap.xml">Sitemap</a></p>
</main>
</noscript>
<script type="module" src="/app.js"></script>
</body>
</html>
`);

// the free JavaScript server (deployment-free/, ready to drop onto Netlify or Vercel) serves the same app from its top level
const site = '../deployment-free';
mkdirSync(site, { recursive: true });
for (const f of ['index.html', 'app.js', 'app.css', 'favicon.png', 'pry-glyph.png', 'pry-app.png', 'pry-share.png']) rmSync(`${site}/${f}`, { force: true });
rmSync(`${site}/fonts`, { recursive: true, force: true });
rmSync(`${site}/chunks`, { recursive: true, force: true });
cpSync(out, site, { recursive: true });
console.log('built', Object.keys(res.metafile.outputs).join(', '));
