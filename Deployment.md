# Deploying Pry

This is the only deployment guide. It covers every supported host, step by step.

After you finish, you have:

1. a **Pry server** online with HTTPS, your history stored on a disk that survives restarts;
2. **auto-update**: every `git push` of the Pry source updates the server by itself;
3. **auto-deploy for your apps**: every `pry save` updates your app on its host within a minute.

Background: [README.md](README.md). Every command: [Commands.md](Commands.md).

## Contents

- [Tokens and passwords: which one goes where](#tokens-and-passwords-which-one-goes-where): read this first
- [Netlify deployment with drag and drop (easiest path)](#netlify-deployment-with-drag-and-drop-easiest-path): $0, no GitHub, no building
- [Free deployment (no server to manage)](#free-deployment-no-server-to-manage): $0, runs on Vercel or Netlify, the full guide
- [Pick a host](#pick-a-host)
- [Before you start](#before-you-start)
- [Settings](#settings)
- [Render](#render)
- [Railway](#railway)
- [Fly.io](#flyio)
- [Your own server (VPS, Raspberry Pi)](#your-own-server-vps-raspberry-pi)
- [Connect from your computer](#connect-from-your-computer)
- [Auto-deploy your own app on every save](#auto-deploy-your-own-app-on-every-save)
- [First-day checklist](#first-day-checklist)
- [Update, back up, roll back](#update-back-up-roll-back)
- [Troubleshooting](#troubleshooting)
- [Todo](#todo)
- [Caveats](#caveats)

---

## Tokens and passwords: which one goes where

Pry has **no usernames and passwords**. It uses two different secrets, and mixing them up is the most common mistake. Wherever another website would ask for a password, Pry asks for your **access token**.

| | **Admin token** | **Access token** |
|---|---|---|
| What it looks like | starts with `pry_` followed by about 40 letters and digits. **You make it yourself** (step 1 of the setup) | a long random string such as `Ul9lPkqKdwCK…`. It does **not** start with `pry_`. **Pry makes it for you** when you create an account |
| Who has one | only the person who runs the site (you). One per site | everyone, for their own account |
| What it is for | proving you are the site's owner to the host: it is the **site's** secret | **signing in as yourself**: it is your password on that site |
| Where you type or paste it | **once**, into your host's settings, in the setting named `PRY_ADMIN_TOKEN` (Netlify: Site configuration, Environment variables). On your own *organization server* it is also the owner's sign-in token: `pry login https://your-server <admin token>` | the web app's **Sign in** page; `pry connect https://YOUR-SITE <access token>`; or the `PRY_TOKEN` setting on your computer |
| Where it must **never** go | the Sign in page of a free site, `pry connect`, chat, screenshots, GitHub | Netlify or Vercel settings, other people |
| If you lose it | set a new value in the host's settings and publish again | cannot be recovered (the site keeps only a scrambled copy): the admin disables the old account and you sign up again |

**Rule of thumb**
- It starts with `pry_` and **you** made it with a command → it is the **admin token** → it goes into the host's `PRY_ADMIN_TOKEN` setting and nowhere else.
- Pry showed it to you **after you clicked Create account** (or after `pry connect … --signup name`) → it is your **access token** → use it to sign in, and keep it in a password manager.

Your Netlify, Vercel or GitHub login is a third thing: your own password on those companies' websites. Pry never sees it.

---

## Netlify deployment with drag and drop (easiest path)

This is the easiest way to put Pry online for free. You do **not** need GitHub, you do **not** need to build anything and you do **not** type any code. You drag **one folder** onto a web page, and a minute later you have your own Pry website where people can sign up, see projects, open pull requests and issues, fork, edit in the browser and download a .zip: everything your local Pry does.

**What you need (three things):**

1. A free account on [netlify.com](https://app.netlify.com/signup) (sign up with your email or GitHub; no credit card).
2. The `pry` program on your computer. To check, open a terminal (on Windows: press the Windows key, type `PowerShell`, press Enter) and type `pry --version`. You should see a number.
3. The folder named **`deployment-free`**. It is inside the Pry folder you downloaded. Do not open it or change anything inside it.

**Step 1. Make the site's admin token.** This is the secret that proves you run the site. It is **not** the token you will use to sign in later (see ["Tokens and passwords"](#tokens-and-passwords-which-one-goes-where)). Copy the line that matches your computer, paste it in the terminal and press Enter.

- Windows (PowerShell): `$b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "pry_" + ([BitConverter]::ToString($b) -replace '-','').ToLower()`
- macOS / Linux: `echo "pry_$(openssl rand -hex 20)"`

You get a line like `pry_3fa9c1...`. Copy it into a private note or a password manager. You will need it once, in step 3. Never share it, and never type it into the Sign in page.

**Step 2. Drag the folder onto Netlify.**

1. Open [app.netlify.com](https://app.netlify.com) and sign in.
2. Click **Add new site**, then **Deploy manually**.
3. Open your file explorer, find the `deployment-free` folder, and **drag the whole folder** onto the box on the Netlify page that says "Drag and drop your site output folder here".
4. Wait until Netlify says **Published**. It shows you a web address like `https://something-random.netlify.app`. (To pick a nicer name: **Site configuration → Change site name**.)

**Step 3. Give the site its admin token.**

1. In your site, open **Site configuration**, then **Environment variables**, then **Add a variable**.
2. **Key:** `PRY_ADMIN_TOKEN`. **Value:** the line you made in step 1. If Netlify shows a list of scopes, keep **Functions** ticked.
3. Click **Create variable**.

**Step 4. Drag the folder again.** The site only reads its admin token when it is published, so publish once more: open **Deploys**, scroll to the box that says "Drag and drop" (or **Deploys → Deploy manually**) and drop the same `deployment-free` folder again. Wait for **Published**.

**Step 5. Check that it works.** Open this address in your browser (use your own address): `https://YOUR-SITE.netlify.app/api/ping`

- You see text starting with `{"pry":1` and a list that includes `"pulls"`: **it works.** Go on.
- You see your web page, or "Page not found": Netlify put the pages online but did not start the server part. Use "If the drag did not start the server" below.
- You see `Set the PRY_ADMIN_TOKEN`: step 3 or 4 was missed. Do them again.

**Step 6. Connect your computer.** In the terminal (use your address and the name you want):

```
pry connect https://YOUR-SITE.netlify.app --signup yourname
```

*You should see `connected to Pry as yourname` and one long token. That is your **access token**: it is what a password would be on this site, and it is different from the admin token (the `pry_…` one). **Copy it into your password manager now.** It cannot be shown again.* To sign in on another computer or in the web app, use this access token.

**Step 7. Send everything.** From any folder:

```
pry push
```

This sends **all** your projects and folders, not just one. You see one line per project, like `✔ myproject 12 objects, 3.1 KB`, then `✔ all 3 done`. After you save more work (`pry save -m "what I did"`), run `pry push` again: only what changed is sent.

**Step 8. Look at it.** Open `https://YOUR-SITE.netlify.app`, click **Sign in**, and paste your token. Your projects and folders are there, the same as on your computer.

**Local only, or the link too? (read this once)**

Your work lives in two places: **your computer** (your project folder, plus your local hub that Pry keeps for you) and **the link** (your Netlify site). **Only you decide when the link is touched.**

| You type | What happens |
|---|---|
| `pry save -m "what I did"` | Saved on your computer only. The link is not touched. |
| `pry push` | Sends **everything** to the link. |
| `pry push --here` | Sends only the project you are in to the link. |
| `pry push --local` | Pushes to your local hub only. **The link is not touched.** |
| `pry pull` | Brings in changes from your **local hub**. The link is not touched. |
| `pry pull --deploy` | Brings in changes made **on the link** (edits in the browser, merged pull requests) into the project folder you are in. |
| `pry connect` | Checks the link still works. |
| `pry connect --off` | Forgets the link. No command uses it until you connect again. Your projects on the site stay. |

- **Does a change on the web reach my computer?** Not by itself. After you edit in the browser or merge a pull request on the site, open a terminal in that project's folder and type `pry pull --deploy`. If you changed the same project on your computer too, Pry joins the two (or lists the files that clash for you to fix), and then `pry push` sends the result back up.
- **I want to work only on my computer for a while.** Just use `pry save`. It never sends anything to the link. Do not run `pry push` (or run `pry push --local`, which pushes to your local hub only). To be extra sure, run `pry connect --off`. Keep your token safe: you need it to connect again.

**Being found: search engines and AI assistants (already built in)**

Your site is ready for search engines and AI answer engines the moment it is live. Nothing to set up:

- **Every public project gets its own real web page** at `https://YOUR-SITE/p/yourname/project`, with its description, README, files, recent changes, a copy-paste `pry clone` line and the structured data (schema.org) that Google and AI assistants read. Every person with a public project gets a page at `/u/yourname`. Private projects have **no** page and look like they do not exist.
- **`/sitemap.xml`** lists those pages and updates by itself. **`/robots.txt`** welcomes search and AI crawlers (Google, Bing, ChatGPT, Claude, Perplexity, Apple and others) and keeps them out of `/api/`. **`/llms.txt`** is a plain-language summary of the site for AI assistants, with the list of public projects.
- The home page has a title, description, social-preview tags, an FAQ in structured data, and text for visitors without JavaScript.
- **To be listed on Google:** open [search.google.com/search-console](https://search.google.com/search-console), add your site address, and submit `https://YOUR-SITE/sitemap.xml`. Do the same in [Bing Webmaster Tools](https://www.bing.com/webmasters). Indexing takes days to weeks.
- **Your own domain:** in Netlify choose **Domain management → Add a domain**, then add a variable `PRY_PUBLIC_URL` with the address, for example `https://code.example.com` (no slash at the end), and publish again. Without it, the pages use whatever address they were opened on.
- **Keep something out of search:** make it private (see ["Folders and who can see what"](#folders-and-who-can-see-what)), or make your account private. Nothing public means nothing listed.

**Good to know**

- **Project names.** A project on the site is called `yourname/project`, for example `asha/website`. Two different people can both have a project called `website`. The only rule is that **one person cannot have two projects with the same name**. To get a project: `pry clone https://YOUR-SITE.netlify.app/r/asha/website`.
- **Update later.** When you get a newer `deployment-free` folder, drag it onto the same site (**Deploys** page). Your projects and accounts are **not** inside the folder (they live safely in your Netlify account), so nothing is lost. Projects you pushed with an older version are found again by themselves.
- **How your keys are protected.** Your access token is only ever sent over `https` (the site refuses it on plain `http`), only in a request header, never in an address. The site stores only a one-way scrambled copy of it. In the browser it lives in a cookie that scripts cannot read. On your computer `pry` keeps it in `~/.pry/config.json`, a file only your account can open. **A token never expires by itself:** once you are connected you stay connected until you run `pry connect --off`, an admin disables your account, or you replace the token. If a token leaks, the admin can disable that account (see "Keeping it free: what to watch"), and you sign up again with a new name.
- **Free limits.** The free Netlify plan pauses the site when its monthly allowance runs out. You are never billed. See ["What free really means"](#what-free-really-means) for the numbers. Close sign-up if you only want your own team: set the variable `PRY_SIGNUP` to `closed`, then publish again.
- **Other people.** Give them the web address. They create an account, and you add them to a project or a folder (see ["Folders and who can see what"](#folders-and-who-can-see-what)).

**If the drag did not start the server.** Netlify does not clearly promise that a dragged folder also starts its server file, and it differs between accounts. If step 5 failed, do this instead (about five minutes): put the Pry source on GitHub (steps 1 and 2 under ["Before you start"](#before-you-start)), then in Netlify choose **Add new site → Import an existing project**, pick your repository, set **Base directory** to `deployment-free`, leave **Build command** empty, set **Publish directory** to `.` and click **Deploy**. Then continue from step 3.

---

## Free deployment (no server to manage)

This is the way to share Pry projects for **$0**, with no server to look after. You put a small JavaScript program on **Vercel or Netlify** (companies that run websites for free), connect free storage to it, and you get a web address like `https://my-pry.vercel.app` where people can create accounts, browse, clone, fork and contribute.

> **Status.** The free server does what your local server does: projects named `owner/name`, folders that group them and decide who can see what, `pry push` (sends everything), `pry clone`, `pry pull`, browsing files and history, project settings and teams, **pull requests, issues, forks, lanes and marks, compare, blame, search, downloading a .zip and editing in the browser**. Not on it: the per-person activity page and the "squeeze" button (it has nothing to squeeze: history is already stored once and compressed). **Vercel and Netlify are built. Cloudflare comes next.** Both were tested here against stand-ins for their storage, not on real accounts, so each guide has a self-test.

### What "free" really means

Free means **$0 while you stay under each company's free limits**. The limits can change and I cannot promise they never will. The code is not tied to Vercel: if a free plan shrinks, you can move to another host or a paid plan.

The figures below were read from each company's documentation on **5 November 2026**. Nothing was measured on a real account, so check the linked pages before you rely on a number.

| | **Vercel Hobby (free)** | **Vercel Pro (paid)** |
|---|---|---|
| Price | $0 | Paid per month; see [vercel.com/pricing](https://vercel.com/pricing) |
| Allowed use | **Personal, non-commercial only** | Commercial use allowed |
| Code running time | 1,000,000 runs a month; 300 s per run; 4 hours of active computing a month | Higher limits |
| Largest single request | 4.5 MB (Pry sends 4 MiB at most) | Same |
| Project storage, **Vercel Blob** (holds your history) | **1 GB**, 10 GB download, 10,000 reads and **2,000 writes a month**. Over the limit, Blob is locked for 30 days (you are not billed) | More storage and operations, billed by use |
| Small-data storage, **Upstash Redis** (accounts, folders, branches) | 250 MB, **500,000 commands a month** (Upstash's FAQ says 10,000 a day: plan for the smaller). Over the limit, commands fail (you are not billed) | Paid Upstash plans |
| Credit card | Not required by Vercel Hobby. **Not confirmed for installing Upstash through Vercel**: see step 7 | Required |

Sources: [Vercel limits](https://vercel.com/docs/limits), [Functions limits](https://vercel.com/docs/functions/limitations), [Blob pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing), [Hobby fair use](https://vercel.com/docs/limits/fair-use-guidelines), [Upstash pricing](https://upstash.com/pricing/redis).

**Netlify (free):** 300 "credits" a month shared by everything, and your site pauses when they run out (no bill). Netlify Blobs is included, but its cost in credits is not published in a form I could verify (see the Netlify section below). **Cloudflare** (not built yet): its free plan is the most generous of the three and has no download fees, but its large-file storage asks for a card. These Netlify and Cloudflare figures are from third-party summaries and are **not verified**.

**How much fits?** The free ceiling is **about 1 GB of project history for the whole deployment** (Blob). Pry stores each version compressed and without duplicates, so a typical code or documents project takes roughly 1–20 MB. That is an estimate, not a measurement: it means very roughly **100–300 ordinary projects**, far fewer if projects hold big images or videos. Built-in safety limits: one project up to 200 MB, one account up to 500 MB (the deployment owner can lower the account limit with `PRY_ACCOUNT_CAP_MB`).

**How much traffic?** Every push uses about 20–30 Upstash commands and one Blob write per 4 MB uploaded. On the free Upstash limit (10,000 commands a day) that is a few hundred pushes a day for everyone together; the 2,000 Blob writes a month means roughly **2,000 upload requests a month** in total. That suits one person or a small team. It does **not** suit a crowd: a busy deployment should use a paid plan.

**Who may use Vercel Hobby?** Only for personal, non-commercial use. A company should use Vercel Pro (or another host) for the same program.

### What you need before you start

- A computer with Windows, macOS or Linux, and the `pry` program installed ([README.md](README.md#install)). Check it works: open a terminal (on Windows: press the Windows key, type `PowerShell`, press Enter) and type `pry --version`. You should see a version number.
- A free **GitHub** account: go to [github.com/signup](https://github.com/signup) and follow the steps.
- A free **Vercel** account: go to [vercel.com/signup](https://vercel.com/signup), choose **Continue with GitHub**, and allow it.
- The Pry source code on your GitHub (steps 1–2 of ["Before you start"](#before-you-start) below show exactly how). **Netlify's drag and drop does not need GitHub at all.** The ready-to-deploy server lives in the folder named `deployment-free` (its source is in `deployment-free-src`).

### Want to try it first? (nothing can go wrong, and nothing is uploaded)

Deploying to Vercel touches nothing on your computer: your projects, your local server and your `~/.pry` folder are not read or changed. The Vercel project is separate and you can delete it at any time from its Settings. If you still want a dry run, you can run the exact same server on your own computer (it needs [Node.js](https://nodejs.org) 24 installed). In a terminal, from the `deployment-free` folder:

```
node adapters/node.js            # first set PRY_ADMIN_TOKEN, see step 1
pry connect http://localhost:8787 --signup yourname
```

then open `http://localhost:8787` in your browser. It forgets everything when you stop it, so it is safe to play with.

### Step 1. Make the admin token

This is the secret of the person who runs the deployment (you), called the **admin token**. It is not a sign-in token for the site: you paste it into the host's settings in step 5 and nowhere else (see ["Tokens and passwords"](#tokens-and-passwords-which-one-goes-where)). It must be at least 16 characters long and you must keep it secret.

- Windows (PowerShell): `$b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "pry_" + ([BitConverter]::ToString($b) -replace '-','').ToLower()`
- macOS / Linux: `echo "pry_$(openssl rand -hex 20)"`

Copy the result into a password manager or a private note. You will paste it into Vercel in step 5. *You should now have a line like `pry_3fa9…`.*

### Step 2. Create the project on Vercel

1. Go to [vercel.com/new](https://vercel.com/new) and sign in.
2. Under **Import Git Repository**, find your `pry` repository and click **Import**.
3. Find **Root Directory** and click **Edit**. Choose the folder `deployment-free` and click **Continue**.
4. **Framework Preset**: leave it on **Other**. Do not change the build settings.
5. Click **Deploy**.

*You should now see a page that says "Congratulations". Opening the new address shows an error such as "Set the PRY_ADMIN_TOKEN environment variable". That is expected: it means the program runs and is waiting for its settings.*

### Step 3. Choose the Node.js version

In your Vercel project, open **Settings → General**, find **Node.js Version** and pick **24.x**. Save.

### Step 4. Add the file storage (Blob) — make it private

1. In your Vercel project, open the **Storage** tab.
2. Click **Create Database** (or **Create**), choose **Blob**, then **Continue**.
3. Name it `pry-files`. When it asks for **Access**, choose **Private**. **This cannot be changed later, and Private is what keeps your files from being readable by anyone with a link.**
4. Connect it to your project for **Production** (tick all environments if you like), and finish.

### Step 5. Add the small-data storage (Upstash Redis) — free plan

1. In the Vercel dashboard open the **Marketplace** (or the Storage tab → **Create Database**) and choose **Upstash for Redis** (it may be called "Upstash KV").
2. Choose the **Free** plan and install it. Connect it to your project.
3. **If Vercel asks for a credit card at this point, stop and read step 7.**

### Step 6. Add your admin token and redeploy

1. Open **Settings → Environment Variables** in your Vercel project.
2. Add `PRY_ADMIN_TOKEN` with the token from step 1. Click **Save**.
3. Optional settings (add the same way):

| Name | What it does | Default |
|---|---|---|
| `PRY_ORG_NAME` | The name shown at the top of the site | `Pry` |
| `PRY_SIGNUP` | `closed` stops strangers from creating accounts. This is only the starting value: once you change it with `PUT /api/admin/signup`, that saved choice wins | open |
| `PRY_PUTS_PER_DAY` | Upload requests one account may send per day (each one uses a Blob write) | 100 |
| `PRY_ACCOUNT_CAP_MB` | Largest history one account may store | 500 |
| `PRY_TRASH_DAYS` | Days a deleted folder or project can be restored | 30 |

4. Open the **Deployments** tab, click the three dots next to the newest deployment and choose **Redeploy**. (Settings only reach a deployment made after you set them.)

*You should now be able to open `https://YOUR-PROJECT.vercel.app/api/ping` and see text that starts `{"pry":1,"mode":"org"`. If you see `"free":1` in it, the free server is running.*

### Step 7. Check the storage works (the self-test)

The storage companies' behaviour was read from documentation but not tested for you, so Pry includes a check you run once. Replace the two parts in capitals.

- Windows (PowerShell): `Invoke-RestMethod -Uri https://YOUR-PROJECT.vercel.app/api/admin/selftest -Headers @{ Authorization = "Bearer YOUR_ADMIN_TOKEN" } | ConvertTo-Json -Depth 5`
- macOS / Linux: `curl -s -H "Authorization: Bearer YOUR_ADMIN_TOKEN" https://YOUR-PROJECT.vercel.app/api/admin/selftest`

*You should see `ok: true` (or `"ok":true`) and three checks. If any check says `ok: false`, the message beside it tells you what is wrong (usually storage not connected to the project, or the project was not redeployed after connecting it).*

**About the credit card.** Vercel Hobby and Vercel Blob do not ask for one, and Upstash says its own free plan does not. Whether Vercel asks for one when you install Upstash from the Marketplace could not be confirmed from the documentation. If it does, do not enter one. Your choices are to stop here, or to ask for the "Blob only" variant (works but burns the 2,000-writes limit much faster). Please report what you saw so this guide can be corrected.

### Step 8. Connect from your computer

In a terminal:

```
pry connect https://YOUR-PROJECT.vercel.app --signup yourname
```

*You should see `✔ connected to Pry as yourname` and a long token printed once. That is your **access token** (your password on this site, not the `pry_…` admin token). **Copy it into a password manager now.** It cannot be shown again.* (The server keeps only a scrambled copy.)

To sign in later with a token you already have, avoid typing it on the command line (it stays in your shell history): run `pry connect https://YOUR-PROJECT.vercel.app` and paste it when asked, or set the `PRY_TOKEN` environment variable first.

Later, to check the connection still works, type `pry connect` on its own. It says either `✔ connected …` or what is wrong and what to type. To point at a different deployment, type `pry connect https://NEW-ADDRESS`. If the old connection stops working, nothing is lost: only the saved address changes.

### Step 9. Send your first project

You do not have to go into a project: `pry push` sends **everything in your local hub** (every project you have saved with Pry, its settings, and the folders it is in). If you have no project yet, make one first (`pry init`, then `pry save -m "first"` in a folder). Then, from anywhere:

```
pry push
```

*You should see one line per project, like `✔ myproject 12 objects, 3.1 KB`, then `✔ all 3 done`.* Your projects are now on the site, as `yourname/projectname`: open `https://YOUR-SITE/` and you see them under **Projects**. After your next `pry save`, run `pry push` again: only what changed is sent. `pry push --here` sends just the project you are in.

Anyone you give access to can get a project with `pry clone https://YOUR-SITE/r/yourname/myproject`. Public projects can be cloned without an account.

### Netlify: drag and drop the folder

The `deployment-free` folder is ready to deploy as it is. Nothing needs installing or building: the web app and the server are already inside it as plain files (the server is one self-contained file, `netlify/functions/api.mjs`). On Netlify the files go into **Netlify Blobs**, which is part of your Netlify account, so there is no second service to set up.

**What "free" means on Netlify:** the free plan gives 300 "credits" a month shared by everything (web requests, server runs, bandwidth, storage), and your site **pauses** when they run out (you are not billed). What a stored file or a Blobs operation costs in credits is **not published in a form I could verify**, so I cannot tell you how many projects fit. Treat it as a small team's server, and watch **Usage and billing** in Netlify for the first weeks. Each Netlify request can carry at most about 3.5 MB (Pry splits uploads for you).

**Step 1. Make the admin token** exactly as in step 1 of the Vercel guide above (16 or more characters, keep it secret).

**Step 2. Drop the folder.** Sign in at [app.netlify.com](https://app.netlify.com) (a free account is enough). Click **Add new site → Deploy manually**, then drag the whole `deployment-free` folder onto the page. Wait for "Published".

> **Important, please check this:** Netlify does not clearly promise that a dragged folder deploys its server file (its *Functions*), and I could not test this on a real Netlify account. After the drop, open `https://YOUR-SITE.netlify.app/api/ping`. If you see text starting `{"pry":1`, it worked. If you see the web app's page or a "Page not found", the server file was not picked up: use the **GitHub method** below instead (it is the same folder, just deployed from GitHub, and Netlify officially supports Functions that way).

**Step 3. Add the admin token.** In your site, open **Site configuration → Environment variables → Add a variable**. Name `PRY_ADMIN_TOKEN`, paste the token, and tick **Functions** (and **Runtime** if you see it) in the scopes. Optional settings (`PRY_ORG_NAME`, `PRY_SIGNUP`, `PRY_ACCOUNT_CAP_MB`, `PRY_TRASH_DAYS`, `PRY_PUTS_PER_DAY`) work the same way as in the table above.

**Step 4. Deploy again** so the setting takes effect: **Deploys → Deploy manually** (or drag the folder onto the page again).

**Step 5. Run the self-test** from the Vercel steps above, with your Netlify address (`https://YOUR-SITE.netlify.app/api/admin/selftest`). You should see `ok: true` and three checks. If it says `Storage is not available`, the site is not running as a Netlify site with Blobs (for example it was opened from a different address); if it says the Node.js is too old, set the environment variable `AWS_LAMBDA_JS_RUNTIME` to `nodejs22.x` and deploy again.

**Step 6. Connect:** `pry connect https://YOUR-SITE.netlify.app --signup yourname`, then push as in the steps above.

**The GitHub method (if the drop did not deploy the server):** put the Pry source on GitHub (steps 1–2 of "Before you start"), then in Netlify choose **Add new site → Import an existing project**, pick the repository, set **Base directory** to `deployment-free`, leave the build command empty and set **Publish directory** to `.`, and deploy. Then continue from step 3.

**To rebuild the folder after changing the source** (only if you change the code): run `npm run build` in `web-src`, then `npm run build` in `deployment-free-src`. Both are described in `deployment-free-src/README.md`.

### Folders and who can see what

A **folder** holds projects (and other folders). You add a person to a folder once and they can open everything inside it, including projects added later. Every folder and project is **public** (anyone can read, no account needed), **private** (only people you list), or — for projects inside a folder — **same as the folder** (the default).

Example: you run a small team with an experienced worker (Asha) and a new worker (Ben).

```
pry folder new team                      # a private folder
pry folder add team asha write           # Asha can read and change everything in team
pry folder add team ben read             # Ben can read everything in team
pry push                                 # sends all your projects, including website and payroll
pry repo move website team               # a project you already have goes into the folder
pry repo move payroll team
pry repo visibility payroll private      # hides payroll from everyone in the folder
pry repo add payroll asha write          # ...except Asha
pry repo add payroll maria read          # Maria is not in the folder at all, but can see payroll
```

Rules the server always enforces:
- You cannot see, clone or even learn the name of something you were not given. It looks exactly like it does not exist.
- A project cannot be more open than its folder: nothing public can sit inside a private folder.
- Only the owner of a folder or project, or the owner of a folder above it, can move or delete it. Deleting moves it to the trash for 30 days (`pry folder trash`, `pry folder restore <id>`); after that it is erased for good, including its stored history. The cleanup runs by itself, at most once an hour, when someone creates an account, a folder or a project.
- A person with `write` can push; `read` can only clone and pull; `admin` can also change who has access.

All commands: `pry folder new|show|list|add|rm|visibility|move|delete|trash|restore` and `pry repo new|show|add|rm|visibility|move|delete` (see [Commands.md](Commands.md#folders-and-projects)). The same things can be done in the web app under **Folders**.

### Keeping it free: what to watch

- Open the Vercel dashboard now and then: **Storage → your Blob / Redis → Usage**.
- If Blob hits its limit, uploads stop and the store is locked for 30 days. If Redis hits its limit, the site stops working until the next day or month. Neither charges you.
- Strangers can create accounts unless you set `PRY_SIGNUP` to `closed` (existing accounts keep working). Each account is limited to 100 upload requests a day (`PRY_PUTS_PER_DAY`), but many accounts together can still use up the free Blob writes, so close sign-up if you only want your own team.
- Anyone can also read public projects, and every read costs a few Redis commands. A very popular public project can use up the free Redis allowance.
- To stop a person, the admin can disable the account: send `PUT /api/admin/users/NAME/disabled` with `{"disabled":true}` and the admin token.
- Your free Upstash database is archived if nobody uses it for 30 days; a push wakes it up.

### Troubleshooting

| You see | It means | Do this |
|---|---|---|
| `Set the PRY_ADMIN_TOKEN environment variable` | The admin token is missing | Step 6, then redeploy |
| `Redis is not connected` | The Upstash storage is not connected to the project, or you did not redeploy | Step 5, then redeploy |
| Self-test: a check says `ok: false` | That storage is not working | Read the message beside it; reconnect the storage and redeploy |
| `not found (or you don't have access)` | Either it does not exist or you were not given access | Ask the owner to add you, or check the spelling |
| `your token isn't valid any more` | The token was replaced, or the account was disabled | `pry connect https://… YOUR_TOKEN` with the right token |
| I lost my token | Tokens cannot be recovered | Ask the deployment admin to disable the old account name and sign up again with a new name |
| `refusing to send your token over plain http` | The address starts with `http://` | Use the `https://` address |
| `this deployment is closed to new accounts` | The admin set `PRY_SIGNUP=closed` | Ask the admin for an invitation |
| `the deployment is paused, busy or over its free limit` | A free limit was reached (HTTP 402, 429 or 503) | Wait, or look at the usage pages above |
| `too large to verify in one update` | A push touched too many files at once | Push in smaller steps (`pry push` after smaller saves) |
| `this repo has reached its size limit` / `quota` | You hit the 200 MB project or 500 MB account limit | Remove large files, or ask the admin to raise `PRY_ACCOUNT_CAP_MB` |
| "Something went wrong" that comes and goes, or `{"error":"server error"}` | The storage service answered badly for a moment (or, on older builds, a long-running server instance used up its short-lived storage login). The site now retries by itself and opens its storage fresh for every request | Update to the newest `deployment-free` folder and drag it onto Netlify. If it still happens, open `/api/me` while signed in: the reply names the kind of error (`code`), which tells what to look at |
| `no longer accepts your token`, although it worked before | Almost always **an older copy of `pry` on your computer** reading a config written by a newer one. A token itself never expires | Find every copy: `where pry` (Windows) or `which -a pry` (macOS/Linux), delete the old ones, and run `pry --update` so one build is left. Then `pry connect` should say `connected` without a token. Only if it still refuses: `pry connect https://YOUR-SITE <your access token>` once |
| `you already have a project named …` | You have two projects with the same name | Give one of them another name, then `pry push` again (the site never mixes up two projects of the same person) |
| Pages look old after an update | The browser kept the old files | Reload with Ctrl+F5 |

---

## Pick a host

Pry keeps history in files, so the host must give it a **disk that stays after a restart**, mounted at `/data`.

| Host | Effort | Auto-update on `git push` | Cost |
|---|---|---|---|
| [Render](#render) | One click | Built in | Paid instance (has disk) |
| [Railway](#railway) | A few clicks | Built in | Paid or trial credit (has volume) |
| [Fly.io](#flyio) | Five commands | GitHub Action included | Pay as you use |
| [Your own server](#your-own-server-vps-raspberry-pi) | Ten minutes | GitHub Action included | Cost of the server |

The Go server below needs a disk, which Vercel, Netlify and Cloudflare Pages do not have. To use Vercel (Netlify and Cloudflare are coming), use the [free deployment](#free-deployment-no-server-to-manage) instead: a different, JavaScript server with the same sync commands.

If you have no preference, pick **Render**.

---

## Before you start

You need three things. Do them once, in this order.

### 1. Put the Pry source on GitHub

Render, Railway and Fly read your code from GitHub, so a push there is what updates the server.

1. Create an empty repository on [github.com/new](https://github.com/new). Name it `pry`.
2. In the Pry source folder, run:

```bash
git init
git add .
git commit -m "Pry server"
git branch -M main
git remote add origin https://github.com/YOUR-USER/pry.git
git push -u origin main
```

Replace `YOUR-USER` with your GitHub name. The `.gitignore` in the folder keeps build files (`dist/`, `node_modules`) and secrets (`.env`) out of GitHub.

### 2. Make an admin token

This is the **admin token**. On your own organization server it is also the owner's sign-in token: you will use it with `pry login https://your-server <token>`. It must be 16 or more characters. (On a free Netlify or Vercel site it is *not* a sign-in token: see ["Tokens and passwords"](#tokens-and-passwords-which-one-goes-where).)

| Computer | Command |
|---|---|
| Windows (PowerShell) | `$b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "pry_" + ([BitConverter]::ToString($b) -replace '-','').ToLower()` |
| macOS / Linux | `echo "pry_$(openssl rand -hex 20)"` |

Copy the result into a password manager. Render makes one for you, so you can skip this step there.

### 3. Install pry on your computer

See [README.md](README.md#install). Check it works: `pry --version`.

---

## Settings

Every host uses the same settings (environment variables).

| Variable | Meaning | Default |
|---|---|---|
| `PRY_ADMIN_USER` | Name of the first owner account | `admin` |
| `PRY_ADMIN_TOKEN` | That account's token, 16 or more characters. Applied on every start, so changing it rotates it | none |
| `PRY_ORG_NAME` | Name on the homepage, used until you rename it in the app | `Pry` |
| `PRY_MODE` | `org` | `org` |
| `PRY_DATA` | Where history is stored. Mount the disk here | `/data` |
| `PORT` | Listen port. Hosts set it for you | `8080` |

If `PRY_ADMIN_TOKEN` is missing on a new server, nobody can sign in.

**Health check:** `GET /api/ping` returns `{"mode":"org","name":"My Pry","pry":1,"rev":""}`. Every config in this repo already points at it.

**Files in this repo:**

| File | Used by |
|---|---|
| `Dockerfile` | All hosts. Builds the server from source |
| `render.yaml` | Render |
| `railway.json` | Railway |
| `fly.toml` | Fly.io |
| `docker-compose.yml` | Your own server |
| `.github/workflows/deploy-fly.yml` | Auto-update for Fly.io |
| `.github/workflows/deploy-vps.yml` | Auto-update for your own server |
| `deployment/Dockerfile` | The installer's kit only (uses a prebuilt binary) |

---

## Render

Auto-update: **on**. Every push to `main` rebuilds and restarts the server.

1. Open this link, with your GitHub name in place of `YOUR-USER`:

   ```
   https://render.com/deploy?repo=https://github.com/YOUR-USER/pry
   ```

   If the repository is private, sign in to Render, choose **New → Blueprint**, connect GitHub, and pick the `pry` repository.
2. Click **Apply**. Render reads `render.yaml` and creates:
   - a web service named `pry` (Docker, `starter` plan);
   - a 5 GB disk at `/data`;
   - a generated `PRY_ADMIN_TOKEN`.
3. Wait for the first build (about 3 to 5 minutes). The service shows **Live** when ready.
4. Get your token: open the `pry` service → **Environment** → `PRY_ADMIN_TOKEN` → **Reveal**. Copy it.
5. Your address is shown at the top of the service page, like `https://pry.onrender.com`.
6. Check it: open `https://pry.onrender.com/api/ping` in a browser.

Next: [Connect from your computer](#connect-from-your-computer).

**Change a setting:** service → **Environment** → edit → **Save**. Render restarts the service.
**Turn auto-update off:** service → **Settings → Build & Deploy → Auto-Deploy → Off**.
**Deploy by hand:** service → **Manual Deploy → Deploy latest commit**.

---

## Railway

Auto-update: **on**. Every push to `main` rebuilds and restarts the server.

1. Go to [railway.com/new](https://railway.com/new) → **Deploy from GitHub repo** → pick `pry`. Railway finds the `Dockerfile` and `railway.json`.
2. Click the new service → **Variables** → add:
   - `PRY_ADMIN_USER` = `admin`
   - `PRY_ADMIN_TOKEN` = your token from [Before you start](#2-make-an-admin-token)
3. Add the disk: right-click the empty canvas → **Volume** → attach it to the `pry` service → mount path `/data`.
4. Open the service → **Settings → Networking → Generate Domain**. Enter port `8080`.
5. Wait for the deploy to turn green. Your address is the domain Railway shows, like `https://pry-production.up.railway.app`.
6. Check it: open `https://<your-domain>/api/ping`.

Next: [Connect from your computer](#connect-from-your-computer).

**Turn auto-update off:** service → **Settings → Source → Disconnect**, or toggle **Wait for CI** to hold deploys until your tests pass.
**Command line instead:** `npm i -g @railway/cli`, then `railway login`, `railway init`, `railway up`, `railway volume add -m /data`, `railway variables --set PRY_ADMIN_USER=admin --set PRY_ADMIN_TOKEN=<token>`, `railway domain`.

---

## Fly.io

Auto-update: **on after step 7**. Every push to `main` runs the included GitHub Action.

1. Install the Fly CLI: [fly.io/docs/flyctl/install](https://fly.io/docs/flyctl/install/). Sign in: `fly auth login`.
2. Open `fly.toml` and change `app = "change-me"` to a unique name, for example `app = "acme-pry"`. Commit and push the change.
3. From the repository folder:

```bash
fly launch --no-deploy --copy-config --name acme-pry
fly volumes create pry_data --size 3
fly secrets set PRY_ADMIN_USER=admin PRY_ADMIN_TOKEN=<your token>
fly deploy
```

4. Your address is `https://acme-pry.fly.dev`. Check it: `curl https://acme-pry.fly.dev/api/ping`.
5. Create a deploy token: `fly tokens create deploy -x 999999h`. Copy the output.
6. On GitHub open your repository → **Settings → Secrets and variables → Actions**:
   - **Secrets** tab → **New repository secret** → name `FLY_API_TOKEN`, value the token from step 5.
   - **Variables** tab → **New repository variable** → name `FLY_DEPLOY`, value `true`.
7. Push any change to `main`. Open the **Actions** tab to watch `deploy-fly` run.

Next: [Connect from your computer](#connect-from-your-computer).

**Deploy by hand:** `fly deploy`.
**Logs:** `fly logs`.
**Server size:** 1 shared CPU, 512 MB memory (set in `fly.toml`).

---

## Your own server (VPS, Raspberry Pi)

Works on any Linux machine with Docker. Ubuntu or Debian shown.

### 1. Prepare the machine

```bash
curl -fsSL https://get.docker.com | sh
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw enable
sudo mkdir -p /opt/pry && sudo chown $USER /opt/pry
```

### 2. Point a name at it

Create a DNS `A` record, for example `pry.example.com`, pointing to the server's IP address. Wait until `ping pry.example.com` shows that IP. Caddy (in `docker-compose.yml`) then gets a free HTTPS certificate on its own.

### 3. Get the code

```bash
git clone https://github.com/YOUR-USER/pry.git /opt/pry
cd /opt/pry
```

For a private repository, add a [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) first and clone with the `git@github.com:` address.

### 4. Create the settings file

```bash
cat > .env <<EOF
PRY_ADMIN_USER=admin
PRY_ADMIN_TOKEN=pry_$(openssl rand -hex 20)
PRY_ORG_NAME=My Pry
DOMAIN=pry.example.com
EOF
chmod 600 .env
cat .env
```

Copy the token into a password manager.

### 5. Start it

```bash
docker compose up -d --build
docker compose ps
docker compose logs pry | tail
curl https://pry.example.com/api/ping
```

The logs should say `pry 2.2.0 server (org mode) on :8080, data in /data`.

`docker-compose.yml` runs two containers: `pry` (history in the volume `pry_data`, restarts on its own) and `caddy` (HTTPS on ports 80 and 443). Without `DOMAIN` it serves plain HTTP on port 80, which is only for a first check.

### 6. Turn on auto-update

1. Create an SSH key pair on your computer: `ssh-keygen -t ed25519 -f deploy_key -N ""`.
2. Add `deploy_key.pub` to `~/.ssh/authorized_keys` on the server.
3. On GitHub open your repository → **Settings → Secrets and variables → Actions**:
   - **Secrets**: `DEPLOY_SSH_KEY` (contents of `deploy_key`), `DEPLOY_HOST` (the server's address), `DEPLOY_USER` (your login name on the server).
   - **Variables**: `VPS_DEPLOY` = `true`.
4. Delete `deploy_key` from your computer.

Every push to `main` now runs `git pull` and `docker compose up -d --build` on the server. The disk (`pry_data`) is untouched.

**Update by hand:** `cd /opt/pry && git pull && docker compose up -d --build`.

### Without GitHub: the installer kit

`pry-setup.exe` (organization mode) unpacks a `deployment` folder with the `Dockerfile`, `docker-compose.yml`, `fly.toml`, `railway.json`, a Linux build of pry, and a `.env` with a generated token. Copy that folder to the server and run `docker compose up -d`. For Fly or Railway, run the CLI steps above from inside that folder. To make the kit yourself, run `scripts\build.ps1`; it creates `dist\deployment`.

---

## Connect from your computer

```bash
pry login https://pry.example.com <your admin token>
pry whoami
cd my-app
pry init
pry save -m "first moment"
pry push
```

Expected output:

```
$ pry login https://pry.example.com pry_0123…
✔ signed in to My Pry as admin (owner)
  new projects will now sync to https://pry.example.com

$ pry push
  created project on https://pry.example.com
  sending 5 new objects
✔ main -> c11adf3c
```

Open `https://pry.example.com`, paste your token, and your project is listed.

Make every save upload by itself:

```bash
pry config autopush on
```

Run this inside each project. After that, `pry save` also pushes.

---

## Auto-deploy your own app on every save

Goal: you run `pry save`; within a minute your app's host has the new version live.

```
 your computer                  Pry server                       app host
 ─────────────                  ──────────                       ────────
 pry save ──autopush──▶ push ─▶ stores the history ◀─ pry pull (every minute)
                                                       │ new moment?
                                                       ▼
                                                  deploy.sh
```

Pry has no webhooks, so the app host checks for news once a minute and runs your deploy step when something new arrived. The Pry server and the app host can be one machine or two.

Run everything below on the app host.

### 1. Make a read-only account for the host

On your computer, in the project folder:

```bash
pry invite deploy
pry team add deploy read
```

The first command prints the deploy user's token once. Save it. `read` access lets the host download the project and nothing else, so a leaked token cannot change your code.

### 2. Install pry on the host and clone the project

```bash
sudo install -m 0755 pry-linux-amd64 /usr/local/bin/pry
sudo useradd -m -s /bin/bash deploy
sudo -iu deploy
pry login https://pry.example.com <deploy user's token>
mkdir -p ~/app-deploy && cd ~/app-deploy
pry clone https://pry.example.com/r/my-app app
```

`pry-linux-amd64` is in `dist/` after `scripts\build.ps1`, and in the installer's `deployment` folder.

Do not create or edit any file inside the `app/` folder. Keep scripts next to it. Add build output and logs to the project's `.pryremove`.

### 3. Write the deploy step

Create `~/app-deploy/deploy.sh`. It runs only when a new moment arrived. Pick the one that matches your app:

```bash
#!/bin/sh
# Docker app with its own docker-compose.yml
set -eu
cd "$(dirname "$0")/app"
docker compose up -d --build
```

```bash
#!/bin/sh
# Static site: copy the files to the web folder
set -eu
rsync -a --delete --exclude .pry --exclude .pryremove "$(dirname "$0")/app/" /var/www/my-app/
```

```bash
#!/bin/sh
# Node, Python or Go service run by systemd
set -eu
cd "$(dirname "$0")/app"
npm ci --omit=dev && npm run build
sudo systemctl restart my-app
```

For Docker, add the user to the docker group: `sudo usermod -aG docker deploy`. For `systemctl`, add a sudoers rule that allows only that one command.

### 4. Write the watcher

Create `~/app-deploy/pry-autodeploy.sh`:

```bash
#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/app"
pry pull
now=$(pry log -n 1 --oneline | cut -d' ' -f1)
last=$(cat "$here/.deployed" 2>/dev/null || true)
if [ "$now" = "$last" ]; then echo "up to date ($now)"; exit 0; fi
echo "deploying $now (was ${last:-nothing})"
sh "$here/deploy.sh"
echo "$now" > "$here/.deployed"
```

Run it once by hand. The first run deploys the current version:

```bash
chmod +x ~/app-deploy/*.sh
~/app-deploy/pry-autodeploy.sh
```

Output over four runs:

```
== 1 first run
deploying 5c12eaad (was nothing)
== 2 nothing new
up to date (5c12eaad)
== 3 new moment, deploy step fails
deploying 3a0dfe19 (was 5c12eaad)
deploy.sh: simulated failure
== 4 next run, failure fixed: the same moment is retried
deploying 3a0dfe19 (was 5c12eaad)
```

`.deployed` holds the last moment that deployed successfully. A failed deploy is retried on the next run. A good one is never repeated. Delete `.deployed` to force a redeploy.

### 5. Run it every minute

**systemd timer (recommended).** Create `/etc/systemd/system/pry-autodeploy.service`:

```ini
[Unit]
Description=Pull the app from Pry and deploy if there is a new moment
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=deploy
ExecStart=/home/deploy/app-deploy/pry-autodeploy.sh
```

Create `/etc/systemd/system/pry-autodeploy.timer`:

```ini
[Unit]
Description=Check Pry for a new moment every minute

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
```

Start it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pry-autodeploy.timer
systemctl list-timers pry-autodeploy.timer
journalctl -u pry-autodeploy.service -n 30
```

The next wait starts when the last run finishes, so runs never overlap.

**Cron instead:**

```
* * * * * flock -n /tmp/pry-autodeploy.lock /home/deploy/app-deploy/pry-autodeploy.sh >> /home/deploy/app-deploy/deploy.log 2>&1
```

### 6. The daily loop

```bash
# on your computer, autopush on
pry save -m "fix the login redirect"
# about a minute later the app host has pulled it and run deploy.sh
```

Deploy right now: run `~/app-deploy/pry-autodeploy.sh`, or `sudo systemctl start pry-autodeploy.service`.

**Roll back:** `pry revert -r <mark> .` then `pry save`. The host follows the newest moment, so the rollback deploys like any other save.

---

## First-day checklist

Run on your computer unless it says otherwise.

1. **Sign in once per computer:** `pry login https://pry.example.com <token>`, then `pry whoami`. It should say `mode org`.
2. **Local-only project when you want one:** `pry init --local`.
3. **Upload on every save:** `pry config autopush on` in each project.
4. **Add people:** `pry invite alice` prints a token once; send it privately. Then `pry team add alice write` inside a project.
   - `read`: browse and clone
   - `write`: also push and edit
   - `admin`: also project settings
   - Owners (`pry invite bob --owner`) manage everyone.
   - The web app does the same under **Organization → People** and a project's **Settings → Team**.
5. **Choose who sees each project:** `pry visibility private|org|public`. Default access for `org` projects and whether `public` is allowed are under the web app's Organization settings.
6. **One account per service:** the deploy user above is read-only on one project. Never put the admin token on a server.
7. **Name it:** `pry about --description "…" --topics go,cli`. Set the organization name in the web app.
8. **Keep the server small:** `pry squeeze --remote` recompresses a project's server copy without loss.
9. **Health:** `curl https://pry.example.com/api/ping`. `pry verify` in a clone checks local history.
10. **Back up** (next section), then restore once to confirm it works.

Security: tokens are stored hashed. Ten wrong tokens in a short time get `429 too many attempts; wait a minute`. Hosted HTML and SVG are served with a sandboxing Content-Security-Policy. The server speaks plain HTTP and the host or Caddy adds HTTPS, so always use `https://`.

---

## Update, back up, roll back

### Update the server

| Host | How |
|---|---|
| Render, Railway | `git push` to `main` |
| Fly.io | `git push` to `main` (after step 7), or `fly deploy` |
| Your own server | `git push` to `main` (after step 6), or `git pull && docker compose up -d --build` on the server |

History is on the disk and is kept across updates.

### Roll back the server

- **Render:** service → **Events** → pick an earlier deploy → **Rollback**.
- **Railway:** service → **Deployments** → earlier deploy → **Redeploy**.
- **Fly.io:** `fly releases`, then `fly deploy --image <image from the earlier release>`.
- **Your own server:** `git checkout <earlier commit>` then `docker compose up -d --build`.

### Back up

| What | How |
|---|---|
| One project | In any clone: `pry backup ../my-app.pryball`. It holds all lanes, shelf and settings. Restore with `pry recover ../my-app.pryball my-app-restored`. Do not write the file inside the project folder. It does **not** hold pull requests, issues or reviews: those live only on the server (see the next row) |
| The whole server | Snapshot the `/data` disk in your host's dashboard. On your own server, stop it (`docker compose stop pry`), find the volume with `docker volume ls`, run `docker run --rm -v <volume>:/data -v "$PWD":/backup alpine tar czf /backup/pry-data.tgz -C /data .`, then `docker compose start pry` |
| Your admin token | Your password manager. If lost, set a new `PRY_ADMIN_TOKEN` and restart; the owner's token is replaced |

Every clone is also a full backup of that project's history, but not of its pull requests, issues and review comments, which exist only on the server
(in each project's `threads/` folder under `PRY_DATA`), nor of people's profiles (in `server.json`). A snapshot of the whole `/data` disk covers all of it.
Forks are separate full copies, so a fork of a large project takes as much disk as the original.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `WARNING: no users exist and PRY_ADMIN_TOKEN is not set (needs 16+ chars). Nobody can sign in!` | The token is missing or shorter than 16 characters. Set it and redeploy |
| `pry login`: `that token isn't valid for https://…` | Wrong token, or the server started with a different `PRY_ADMIN_TOKEN` |
| `pry login`: `that's a local pry server, not an organization server` | The address is a local `pry serve`. The deployed one runs `PRY_MODE=org` |
| `✖ you don't have access: you need write access to <project>` | The account has `read` only. Run `pry team add <user> write` |
| `the remote's "main" has moments you don't have: pry pull first (or push --force)` | Someone pushed first: run `pry pull`. Or you rewrote history with `undo` or `rebase`: `pry push --force` (needs `admin` on the project) |
| App auto-deploy: `you have unsaved changes: pry save or pry shelf first` | A file changed or was added inside the host's `app/` folder. `cd app && pry status` shows which. Delete stray new files, or `pry revert .` for edited ones |
| `429 too many attempts; wait a minute` | Too many wrong tokens from one address. Wait one minute |
| `can't merge yet: these files conflict with …` | A pull request clashes with its base lane. The server never writes conflict markers; resolve it on a machine (`pry pull`, `pry join`, `pry push`) and merge again |
| A fork or pull request says `couldn't copy the project` / `couldn't copy the fork's moments` | The disk is full or the source project is damaged. Free space, run `pry verify` in a clone of it, retry |
| Browser says the certificate is invalid | DNS does not point to the server yet, or ports 80 and 443 are closed. Check `docker compose logs proxy` |
| Render: blueprint asks for a card or says disks need a paid plan | Disks need a paid instance. Keep `plan: starter` or higher in `render.yaml` |
| Render or Railway: history is gone after a restart | No disk at `/data`. Attach one and redeploy |
| Railway: `502` or "Application failed to respond" | The domain port is wrong. Set it to `8080` under **Settings → Networking** |
| Fly: `app = "change-me"` error or name taken | Pick another name in `fly.toml` and in the `fly launch` command |
| Fly: `deploy-fly` does not run | `FLY_DEPLOY` must be a **variable** set to `true`, and `FLY_API_TOKEN` a **secret** |
| Own server: `deploy-vps` fails at `ssh` | Check the three secrets, that the public key is in `authorized_keys`, and that `/opt/pry` is a `git clone` |
| `permission denied` writing `/data` | Rebuild with the repo's `Dockerfile`; it fixes disk ownership on start |

---

## Todo

- Replace `YOUR-USER` in this file and in the comment at the top of `render.yaml` with the real GitHub address, and publish the repository.
- Replace `app = "change-me"` in `fly.toml`.
- Run the full path once on each host (Render, Railway, Fly.io, own server) and note any screen that has changed.
- Publish a Railway template so Railway also gets a single deploy button with the disk and variables included.
- Publish a ready-made image (for example on `ghcr.io`) so hosts can skip the build and start in under a minute.
- Build ARM images for Raspberry Pi and Fly ARM machines.
- Add a script that installs the app watcher and its systemd timer in one command.
- Add webhooks to pry so app hosts update the moment you save, with no one-minute wait.

---

## Caveats

- **Tested:** the Pry server, sign-in, permissions, push and pull, and the app watcher script were run against a local `pry serve`. The Go build of `./cmd/pry` compiles.
- **Not run on real hosts:** the Docker image build, the volume-permission fix in the `Dockerfile`, Caddy HTTPS, the systemd units, both GitHub Actions, and the Render, Railway and Fly.io steps. They follow the config files in this repo and each host's public documentation. Expect to adjust a button name or a path on the first run.
- **Prices and limits change.** Check each host's pricing page. Disks are paid features on Render. Railway volumes and Fly volumes have size and plan limits.
- **One server only.** The history is files on one disk, so run exactly one instance. Do not scale a Pry service to two.
- **Collaboration data is not synced to clones.** Pull requests, issues, reviews and profiles are stored on the server only (`threads/` in each project, `server.json`); back up the data disk to keep them.
- **Fly.io volumes belong to one machine and one region.** Keep `min_machines_running = 1` and do not add machines.
- **Railway cannot declare a disk in `railway.json`.** Add the volume by hand, as in step 3, or the data is lost on restart.
- **Render's generated token is shown only in the dashboard.** Save it when you copy it. To replace it, edit `PRY_ADMIN_TOKEN` and save.
- **HTTPS is required.** Tokens travel in request headers. Never use plain `http://` over the internet.
- **Apps update by polling.** The delay is up to one timer interval (1 minute in this guide).
- **The `app/` checkout on the app host must stay clean.** Any extra file inside it stops `pry pull`.
- **The deploy account is read-only on purpose.** It cannot push, so deploys cannot change your code.
- **Both GitHub Actions stay off until you set their variable** (`FLY_DEPLOY` or `VPS_DEPLOY`) to `true`.
- **Build time.** The pry binary is about 11 MB. A build from source downloads Go modules first and can take several minutes on small build machines.
- **`deployment/Dockerfile` is for the installer kit only.** It needs `pry-linux-amd64` next to it. Use the root `Dockerfile` everywhere else.
- **Go version.** `go.mod` requires Go 1.26.0. The `Dockerfile` uses the latest `golang:alpine` image, which must be 1.26 or newer.
