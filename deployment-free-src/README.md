# Pry, free edition: source (`deployment-free-src/`)

The source and tests of the JavaScript server that runs on Netlify or Vercel's free plans. The folder you actually deploy is **`../deployment-free/`**: it is generated from this one and contains only what a host needs (the web app, the host settings, and the server bundled into one file per host). Users' guide: [../Deployment.md](../Deployment.md#free-deployment-no-server-to-manage).

```
core/             host-neutral server: router, accounts, folders (nodes), objects (packs), refs, wire format
core/api/         HTTP handlers (auth, nodes, sync, browse)
adapters/         node.js (local, in memory), vercel/ (Upstash Redis + private Vercel Blob), netlify/ (Netlify Blobs)
deploy-files/     the host settings copied into the deployable folder (_headers, _redirects, netlify.toml, vercel.json, ...)
build.mjs         builds ../deployment-free
test/             node:test suites; test/e2e drives the real `pry` binary against each host's entry point
```

## Rebuild the deployable folder

```
cd ../web-src && npm run build        # the web app, copied into ../deployment-free
cd ../deployment-free-src && npm install && npm run build   # the server bundles and host settings
```

## Run it on your own computer

```
PRY_ADMIN_TOKEN=any-secret-of-16-or-more-characters PORT=8787 node adapters/node.js
pry connect http://localhost:8787 --signup yourname
```

Storage is in memory there and vanishes when you stop it.

## Tests

`npm test` (Node 24). The end-to-end tests build the Go `pry` binary, so Go must be installed; without it they are skipped. Each host's entry point (Vercel, Netlify) is also run through the whole end-to-end scenario on a faithful stand-in for that host's storage.

## How safety is organised

- **One access function** (`core/access.js`) decides what a person may do on a folder or project. Every route goes through `core/router.js`, which asks `core/nodes.js` (which uses that function) *before* any data is read or written. `test/matrix.test.js` walks every route x person x project kind.
- Anything you may not see answers exactly like something that does not exist (same status, same body).
- Tokens are random, shown once, stored only as hashes, and compared in constant time. Valid tokens are never rate limited; guesses are.
- Uploads are hash-verified object by object, refs move by compare-and-swap, new commits must have every folder and file chunk present, and the JSON of commits and folders is parsed strictly (the Go client and this server must read it identically).
- Request bodies are capped while streaming; decompression is capped before it allocates.

## Things to know

- The behaviour of Vercel Blob, Upstash Redis and Netlify Blobs was taken from their documentation and checked against stand-ins. `GET /api/admin/selftest` (admin token) checks the real thing after a deploy.
- Forks, archives, compare, blame, search, pull requests and issues are not in the free server yet. Any code that sets a ref later (fork, import) must run the same closure check as `core/refs.js`'s `updateRef`.
- Not built yet: the Cloudflare adapter.
