PRY, FREE EDITION - this folder is ready to deploy. Nothing here needs installing or building.

Netlify:  drag this whole folder onto https://app.netlify.com/drop  (or: Add new site -> Deploy manually)
Vercel:   import it as a project (framework "Other", no build) or run `vercel` in this folder

After the first deploy, set the PRY_ADMIN_TOKEN setting (the admin token: a secret of 16 or more characters that only you keep; it is NOT what you sign in with) and deploy again. Signing in uses the access token Pry shows you when you create an account.
Full step-by-step guide: Deployment.md, section "Free deployment", in the Pry source.

Contents (all generated, do not edit by hand; the source is in deployment-free-src):
  index.html, app.js, app.css, fonts/, ...   the web app
  netlify/functions/api.mjs                  the server, for Netlify (one self-contained file)
  api/index.js                               the server, for Vercel (one self-contained file)
  _redirects, _headers, netlify.toml         Netlify settings
  vercel.json, package.json                  Vercel settings
