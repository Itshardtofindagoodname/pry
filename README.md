<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="icons/logo-dark.svg">
    <img src="icons/logo-light.svg" alt="Pry" width="280">
  </picture>
</p>

<h1 align="center">Pry project</h1>

**Version control that lives on your machine.** Pry keeps every version of a project in a small hidden `.pry` folder,
shows all your projects on a web homepage that runs on your own computer, and can be deployed as a server you own
so a team can sync with it. Single static binary, no dependencies, no account with anyone.

```
pry init                 # start tracking this folder
pry save -m "first"      # capture a moment (a snapshot)
pry server               # your projects at http://localhost:7777
```

Other docs: **[Commands.md](Commands.md)** (every command, with examples) · **[Deployment.md](Deployment.md)** (run your own server, auto-deploy on push).

> Version described here: **pry 2.2.0**. Numbers in this file were measured on one machine (Windows 11, git for Windows 2.55)
> and can be reproduced with the steps in [Reproduce the numbers](#reproduce-the-numbers). They will differ on your hardware and data.

---

## Contents

1. [Install](#install)
2. [How it works](#how-it-works)
3. [Features](#features)
4. [Local vs. online](#local-vs-online)
5. [Teams: folders, people and who can see what](#teams-folders-people-and-who-can-see-what)
6. [How compression works](#how-compression-works)
7. [Measured results](#measured-results)
8. [Tests and reliability](#tests-and-reliability)
9. [Known limits and gotchas](#known-limits-and-gotchas)
10. [Project layout and building](#project-layout-and-building)

---

## Install

**Windows:** build once, then run the installer.

```
powershell -ExecutionPolicy Bypass -File scripts\build.ps1
dist\pry-setup.exe
```

The wizard asks for an install folder (optionally added to PATH / Start menu / desktop), your name, and whether you want
**local** mode or an **organization server** URL. Open a *new* terminal and type `pry`.
Silent install: `pry-setup.exe --silent --dir "C:\Tools\Pry" --mode local --name Me` (add `--user` for no admin rights).
Uninstall: Settings → Apps → Pry, or `pry-setup.exe --uninstall`. Your projects and `~/.pry` are never deleted.
Other flags: `--org-url`, `--token`, `--email`, `--port`, `--hub`, `--no-path`, `--no-startmenu`, `--desktop`, `--no-kit` (skip the deployment kit), `--no-elevate`.

**Updating:** set the update source once (`pry config update-source <your dist folder>`), then after each new build run `pry --update` (details in [Commands.md](Commands.md#updating-pry)).

**Linux / macOS:** `build.ps1` also produces `dist/pry-linux-amd64`, `pry-linux-arm64`, `pry-darwin-amd64`, `pry-darwin-arm64`.
Each is one static binary: copy it somewhere on your `PATH` and rename it `pry`. Building from source needs only Go
(`go build -o pry ./cmd/pry`); the web app is already built and committed in `internal/hub/web`.

---

## How it works

Three pieces, all the same `pry` binary:

1. **The CLI** (`pry save`, `pry log`, …) records snapshots of a folder.
2. **A history store** in a hidden `.pry` folder inside each project.
3. **A server** (`pry server` locally, `pry serve` for a deployed one) that shows projects in a browser and lets people sync.

```
 your folder ──pry save──▶ .pry  (history on your disk)
                              │
              ┌───────────────┴────────────────┐
        local mode                          org mode
   every save is mirrored to          pry push ──▶ your own server
   ~/.pry/hub, shown by               (VPS, Fly, Render, Railway…)
   `pry server` on localhost          teammates: pry login, pry clone, pry pull
```

**Vocabulary** (every git-style name still works as an alias):

| Pry | Git | Meaning |
|---|---|---|
| moment (`save`) | commit | a saved snapshot of the whole project |
| lane | branch | a parallel line of work; the default lane is `main` |
| `hop` | checkout / switch | move to a lane, a mark, or any moment |
| `join` | merge | fold one lane into another |
| `shelf` | stash | put unfinished work aside |
| mark | tag | a permanent name for a moment |

**What a save does.** `pry save` looks at the project (skipping anything in `.pryremove`, plus `.pry` and `.git`),
splits changed files into content-defined chunks, stores the chunks it hasn't seen before, and writes one moment pointing at
the new tree. There is no staging step: with no `pry add`, everything is saved. A stat cache lets unchanged files be skipped
without re-reading them.

**What `.pry` contains** (inspect it yourself):

```
.pry/config.json        project name, remote, autopush flag
.pry/HEAD  lanes/  ...  which lane you are on, and the tip of each lane
.pry/objects/           pack-000001.pak (compressed data) + index.log (append-only index)
.pry/oplog              everything pry has done here (powers `pry undo` and `pry ops`)
.pry/statcache          file size/time cache for fast `status`
```

**What a server does.** `pry serve` stores each project the same way under `PRY_DATA/repos/`, keeps users and
settings in `server.json`, serves a sync API (`/api/r/<name>/…`) and the web app. `pry push` asks the server which objects
it is missing and uploads only those (zstd-compressed in transit).

---

## Features

### Everyday version control
- **Save / status / diff / log / show / blame**: line-level diffs, per-file history, and who last changed each line.
- **Lanes, hop, join**: parallel work with a 3-way, line-level merge. Unsaved edits that don't clash *travel with you* when you `hop`.
  Conflicts are written as `<<<<<<<` markers, and `pry save` refuses to save leftover markers unless you pass `--force`.
- **cherry** (copy single moments) and **rebase** (replay a lane on top of another), both resumable with `--continue` / `--abort`.
- **Marks** for releases; **shelf** for work in progress; **revert** to restore files from any moment.

### Safety nets
- **`pry undo`** takes back the last save, amend, join, pull, cherry or rebase. Undone moments stay stored.
- **`pry ops`** lists everything pry has done in the project.
- **Automatic shelf copies**: `revert`, `hop --force` and `undo` shelve your edits first (shown as "automatic safety copy" in `pry shelf list`).
- **`pry verify`** re-hashes every stored object; **`pry backup`** writes the whole history, lanes and shelf into one `.pryball` file; **`pry recover`** rebuilds from it.
- Content is addressed by SHA-256 and each compressed block carries a zstd CRC.

### Local mode (default, works offline)
- Nothing leaves your computer. Every `pry save` is also mirrored to a local hub (`~/.pry/hub`), so you get a second copy on disk.
- `pry server` opens a homepage listing all your projects at `http://localhost:7777`; `--status` and `--stop` manage it.

### Online mode (your own server)
- Deploy the same binary with Docker on any host that gives it a persistent disk (see [Deployment.md](Deployment.md)).
- **People and permissions:** `pry invite bob` creates an account and prints a token (shown once). Per project: `read`, `write` or `admin`.
  Visibility is `private` (only people you add), `org` (everyone invited can read) or `public` (anyone with the link).
- Tokens are stored hashed on the server. Repeated bad sign-ins are rate-limited (HTTP 429). Uploaded HTML/SVG is served with a sandboxing CSP.
- Deleted projects go to **Deleted** in the dock and can be restored there, or erased for good (kept 30 days by default; you set the number on that page).

### The web app (bundled; nothing loads from a CDN)
- Browse files at any lane, mark or moment. **Every `.md` file in the project is shown on its page as a tab** (primary file first, default `README.md`).
  In project **Settings** you can pick the primary file, switch to "only the primary file", or hide the Markdown section (`pry about --docs tabs|primary`).
- **Automatic project details**: `pry init` writes `.pryabout` (description and tech tags) from `package.json`, `Cargo.toml`, `pyproject.toml`, the README and the file types. Refresh it after the project grows with `pry about --detect`, or with **Detect from project** in the pencil next to the description on the project page.
  When `.pryabout` has a description it is the one shown; the **Settings** description is the fallback, and tech tags are combined with topics.
  The **projects page** shows that same description, its tech chips and the latest moment on every card, so you can tell projects apart without opening them.
- The **file list** shows the latest moment that touched each file as a link to its changes, with its age and author. A folder shows the moment of the most recently edited file inside it, so the list reads like a history, not a bare directory.
  Links inside Markdown work as on a code host: `[Install](#install)` jumps to that heading, and `[Commands](Commands.md#section)` opens the file at the heading.
- Syntax highlighting for the common languages
  (JS/TS, Python, Go, Rust, Java, C/C++, PHP, SQL, HTML/CSS, JSON, XML, YAML, Markdown, shell, TOML, Dockerfile, and more).
- In-browser **editor** (CodeMirror 6) with parser-based error underlines and lint rules: unresolved merge-conflict markers, tabs in YAML,
  mixed indentation, trailing whitespace, and leaked secrets (AWS access keys, private keys).
- Search over names and code, per-file history and blame, commit pages with diffs, upload / rename / delete, and a
  `.zip` download of any moment.
- **Compare** takes any lane, mark or moment id on either side (not only branch names) and shows how far apart they are in both directions.
  A moment's page lists **every lane and mark that already contains it**, so "which branches have commit X?" needs no command line.
- **Batch edits:** "Add to batch" on the editor (or on an upload) keeps the change in your browser tab, so you can edit several files and
  commit them together as one moment. **Upload a folder** with the Folder button, or drop files and whole folders on the file list.
  A file replaced under the same name shows the new content at once: the server answers raw files with a content-based `ETag`.
- A **Docs** page with a command cheat sheet, and a **Settings** page for the options below.

### Forks, pull requests and issues
Available on an organization server and on the local server (`pry server`); in the web app and from the command line (`pry fork`, `pry pr`, `pry issue`).
- **Fork** makes your own copy of a project you can read: every lane, mark and moment, private by default, with you as its admin.
  A fork remembers where it came from and shows *N ahead, M behind*; **Sync** moves its default lane forward when the original has moved on.
- **The Forks tab ranks forks by what each one has actually done**, not by when it was copied: its own moments (ahead / behind),
  a 12-week activity bar, who wrote them, and a status: *Active* (own work in the last 30 days), *Quiet* (6 months), *Dormant*, or *Unchanged*.
  Unchanged copies can be hidden, which is the answer to "which of these 4,000 forks is worth looking at?".
- **Pull requests** propose a lane, from the same project or from one of its forks, into a lane of the original. The page shows the moments,
  the diff against where the lane left the base, a conversation, and whether the merge would clash right now. If the proposed lane gets new moments, the request follows it.
- **Merge three ways:** *Join* (keep the moments, add a joining moment; a plain move forward when the base hasn't changed),
  *Squash* (one new moment) or *Straight line* (each moment replayed on top, keeping its author, time and message, so history stays linear without any command-line work).
  A merge that would conflict changes nothing and names the files. **Resolve conflicts here** (on the pull request) opens the clashing files in the browser, see below.
- **Reviews are sent as one update.** Click a line number in the Changes tab to write a comment; comments wait in a draft (kept across reloads) until you press *Send review*,
  together with a verdict (comment, approve, request changes; the last two need write access). One review is one entry in the conversation, not one ping per line.
- **Issues and pull requests both have a separate, editable Summary** above the conversation: where it stands, what is decided, what is open, for people who won't read forty comments.
  Issues also carry labels. Both are numbered together per project (`#1`, `#2`, …).
- **Conflicts are settled in the browser.** Each clashing file shows both versions in colour with *Keep main* (the base lane's name) / *Keep this lane* / *Keep both* above every clash (or type your own text,
  or take one whole side). A file edited on one side and deleted on the other, and a file that isn't text, asks you to pick a side. **Merge stays off until every file is settled**; the server then re-checks
  every answer and either merges everything as one moment (join or squash) or changes nothing. If either lane moves while you work, nothing is merged and you reload. The same buttons appear in the editor above
  any file that already holds `<<<<<<<` markers.
- Pull requests, issues and reviews live **on the server**, next to the project; `pry push`, `pull` and `clone` do not carry them.

### Open in editor: the project as a workspace
The **Open in editor** button (project header, and on every file) opens the project full screen like a code editor, on the lane you are viewing:
- **Explorer** on the left (folders open as you click them, a *Find a file* box searches names), **tabs** across the top, syntax highlighting, error underlines and the lint rules above, a status bar with language, line, line endings and error counts.
- **Open as many files as you like and edit them all.** Every file you change wears an **E** (a new file an **N**), in the explorer, on its tab and in the **Changes** list, and is drawn in amber; a folder holding edited files shows a dot.
  Nothing reaches the project until you save.
- **Save one or save all.** *Save* (Ctrl+S) saves the file you are looking at as its own moment; *Save all* (Ctrl+Shift+S) saves every edited file as **one** moment. The message box is optional ("Update app.js, util.js" is used if you leave it empty).
  After *Save all* a window shows the **diff of everything that was just saved**, and that's it. *Diff* in the Changes list shows any file's unsaved changes before you save; *Revert* throws a file's edits away.
- **You can't overwrite someone else's work by accident.** Every file remembers which moment its text was read from. If the lane moved on and changed a file you are saving, **nothing is saved**:
  your edit is folded into the newest version, and where both of you changed the same lines the conflict buttons appear. A file with an unsettled clash can't be saved until it is settled.
- **Nothing is lost on the way.** Unsaved edits survive a reload or leaving the editor (kept in the tab), closing a tab keeps its edits in the Changes list, and the browser warns before you close the page with unsaved edits.
  Files with CRLF line endings stay CRLF; a byte-order mark is kept; files that aren't UTF-8 text, binaries and files over 2 MB are shown but not edited here (upload a replacement on the Files page).

### Lanes: delete in one click, merge and delete many at once
- **Delete a lane from the browser.** The lane picker in a project's header lists the lane you are on, the default lane and the most recently active ones, **at most five**, with a small trash button on every lane you may delete,
  and a **merged** tag on lanes whose moments are all in the default lane already. From five lanes up it ends with **Show all lanes (N)**. One click on the trash (in the picker or on the Lanes & marks page) asks one question:
  if the lane has moments that exist nowhere else it says so (they stay until the next squeeze, then they are gone unless a mark or pull request holds them) and offers **Merge into main, then delete**.
- **Who may delete what:** an admin can delete any lane except the default one. Someone with write access can delete a lane once everything on it is in the default lane, so nothing can be lost; for anything else the server answers
  *only an admin can delete a lane that isn't merged into main yet*. Deleting a lane never touches an open pull request that proposes it: the request keeps its moments.
- **The all-lanes page** (*Show all lanes*, or *Manage all lanes* on Lanes & marks) lists every lane with its latest moment, how many moments it is ahead of and behind the default lane, a *merged* tag and its open pull request.
  Filter by name, message or author; sort by most recent, name, or most unmerged work. Tick lanes (or press *Select the N merged lanes*), then:
  - **Merge** them into the default lane (or any other lane) with Join, Squash or Straight line, with **Delete after merging** to remove each lane that went in. Each lane is its own step, in order:
    a lane that clashes is left exactly as it was and reported (with a link to open a pull request and settle it), and the rest carry on. A lane is deleted only after its merge succeeded. Open pull requests for a merged lane close as merged.
  - **Delete** them (one confirmation that names how many hold work that exists nowhere else).
  - A result list shows what happened to every lane.

### Finding your way around
The slim bar at the top holds the Pry name and one button: **Create your pry** (the guided start in the docs) while you are signed out, **Docs** once you are signed in. Your handle, your account's public or private tag and **Sign out** live on your own profile page, not in the bar.
Everything else is in the floating dock at the bottom of every page: **Projects**, **Folders** (folders, people and visibility: see [Teams](#teams-folders-people-and-who-can-see-what)), **Deleted** (things waiting to be erased), **Docs**, your own page, **Appearance** and, on your own organization server, the owner's **Organization** (name, accounts). Point at an icon for its name.
There is no separate Home settings or Profile page: Projects starts with your profile, and **Edit profile** is on it. Pry has no tagline setting.

The docs keep their menu and "on this page" list in view while you scroll, and the search understands questions: type "how to create my own token" and it finds the sections about tokens, with the matching words marked. A link can carry a search: `#/docs/create?search=deploy+to+netlify`.

### Fonts and the logo
Titles are set in Fraunces, text in Hanken Grotesk and code in JetBrains Mono. All three are open fonts (SIL Open Font License 1.1, see `cmd/pry-setup/ui/fonts/OFL.txt`) and ship inside the program, so a page never asks Google Fonts or any other service for anything.
The logo lives in `icons/` as SVG (`logo-light`, `logo-dark`, `logo-mono`, `symbol`, `symbol-mono`, `wordmark`, `app-icon`). `node scripts/make-icons.mjs` turns them into the PNGs and the Windows icon the app uses, and `python scripts/make-winres.py` embeds that icon into the `.exe` files.

### Appearance: themes and surfaces

Each person chooses how their own pages look, and everyone who opens those pages sees that choice: there is no light/dark switch for visitors.
The site itself (home, docs, folders) wears the look of its owner, the first account made on it, so a visitor sees one consistent site. A profile, and on a free site that person's projects, wear that person's own look. A link to a profile (`/u/name`) opens the app straight away, already in those colours, and its preview card is drawn in them too.
Open the palette icon in the dock (signed in) or **Appearance** on your profile. Pick a **theme** (Chalk, Pry Night, Tornedo, Catppuccin Latte / Frappé / Macchiato / Mocha, Nord, Dracula, Monokai, Tokyo Night, Gruvbox, Rosé Pine, Solarized) and a **surface** (flat, glass, soft or hard). Changes preview on the whole page; Save keeps them. Shared links to your profile show `@yourname` with "pry" beside it, your about line, and a card drawn in your theme.

### Profiles and the contribution graph
Every person has a page (`#/u/<name>`), and the home page opens with your own. There are no cards, boxes or badges on it: the page is type on a quiet background, with one thing that glows.
On the left, the name set large, then a few plain sentences (where you're from, your site, since when), your about text, your **stack** (each name underlined with a highlighter stroke) and your **setup**
(editor, OS, terminal, keyboard, anything). Long names, links and values wrap instead of spilling out, down to phone width. On the right, the climb, and under it the numbers as one readable sentence.
- **The climb**, not a calendar grid: your last year as a hillside. The line adds up every moment you saved, from a year ago to today, so it only ever goes up: steep where you worked a lot, flat where you rested,
  amber for a week with four or more active days. **Flags** mark the milestones you passed (25, 100, 250 moments …) and a **dotted route** runs from today to the next flag, labelled with how many moments away it is.
  Under the hill, one tick per day, lit amber when you saved something and taller for busier days. The line draws itself when the page opens and the total counts up. Move along the hill and the heading tells you that day
  ("Fri 15 May: 1 moment, 302 so far"). A soft amber dawn behind it gets brighter the more you worked. Beneath: what to do today, and your next two goals: the next moment milestone and the next streak length, each with a progress line.
- **An empty year is an invitation.** With nothing saved yet you get a bare hill, "Day one", a dotted route from your feet to a "first moment" flag with a spark walking up it, the one command that plants the first step
  (`pry save -m "what changed"`, with a Copy link) and the first two goals. When today is still empty your marker breathes in amber and the page says so. Everything moves once, on load, and not at all if the system asks for reduced motion.
  The climb counts **every lane** (not only the default one), counts each moment **once** (a fork's copy of your work doesn't count twice), leaves out join moments,
  buckets days by **your own clock** instead of UTC, and only includes projects the viewer is allowed to read.
- Streaks (current and longest), active days, busiest day, **where the work went** (per project, with your share of each, last year or all time),
  **when you work** (weekday × hour), recent moments across projects, languages weighted by your share of each project,
  and your pull request, review and issue counts.
- **Open work across projects:** your open pull requests and issues, and the pull requests waiting for your review.
- Moments are matched to you by your account name, plus any **aliases** you list (other author names or emails you commit under). Edit it all with "Edit profile".

### What people ask GitHub for, and where pry stands
| Request | In pry |
|---|---|
| Which forks are actually active? | **Done.** Forks tab: ahead / behind, activity bar, status, people |
| Which branches contain commit X? | **Done.** Listed on the moment's page |
| Diff any two branches, or any two points | **Done.** Compare accepts lane, mark or moment id, with ahead and behind |
| An editable summary apart from the comment stream | **Done.** Summary block on every pull request and issue |
| Batch several review comments into one notification | **Done.** Drafted locally, sent as one review |
| Linear history without command-line juggling | **Partly.** "Straight line" merges replay the lane onto the base; it refuses on conflicts, and a lane that contains joins can't be replayed. Rewriting the lane itself on the server ("auto-rebase") is not built |
| Edit several files in the browser, upload folders, replace images | **Done.** *Open in editor* (many files, E marks, save one or all, diff of the save), batch, folder upload and drag-and-drop, `ETag` so replaced images show at once. There is no in-browser terminal or side-by-side split |
| Resolve merge conflicts without a terminal | **Done.** Pull requests: *Resolve conflicts here*. Files with markers, and saves over someone else's edit, get the same buttons |
| Contribution graph that counts all branches and your timezone | **Done.** See above |
| Project management: portfolio views, reporting | **Minimal.** One list of your open work across projects, labels, and summaries. No boards, time tracking or reports |
| Faster CI, storage limits, maintained core actions | **Not applicable.** pry has no CI runner |

### Customization (`pry about …` or the web Settings page)
Per project: description, website, license, topics, banner, pinned files, README override, links, icon (the Pry icon or your project's own logo), theme, density,
hidden sections (including the Pull requests, Issues and Forks tabs), custom CSS, default lane, editor tab size, archive (read-only). Per organization: name, default access,
whether public projects are allowed, trash retention. Pin projects on the homepage to use it as a portfolio.

### `.pryremove`
Like `.gitignore` (`node_modules/`, `*.log`, `/root-only`, `**/cache`, `!keep-me.log`). `pry init` inspects the folder
(`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, `pom.xml`, …) and writes a starter that already excludes build output and secrets such as `.env`.

---

## Local vs. online

> **Free online option:** a JavaScript server (ready to deploy in `deployment-free/`) runs on Vercel's or Netlify's free plan (no server to manage) with accounts, nested folders, per-project privacy, and `pry connect` / `pry push <url>`. See [Deployment.md](Deployment.md#free-deployment-no-server-to-manage).

| | Local mode | Online (org) mode |
|---|---|---|
| Where history lives | your disk (`.pry`) + a mirror in `~/.pry/hub` | your disk **and** a server you deploy |
| Command to see projects | `pry server` → `http://localhost:7777` | open your server's URL |
| Sharing | none (single machine) | `pry push`, `pry pull`, `pry clone` |
| Accounts | none | owner / member roles; per-project read / write / admin |
| Needs internet | no | only to sync |
| Set up with | nothing (default) | `pry login https://your.server <token>`; see [Deployment.md](Deployment.md) |
| Hosts that work | – | anything that runs a container with a **persistent disk at `/data`** (VPS, Fly.io, Render paid, Railway, home server) |
| Hosts that cannot | – | Vercel, Netlify, Cloudflare Pages (serverless, no persistent disk) |

Switch with `pry config mode org|local`, or per project with `pry init --org` / `--local`.

---

## Teams: folders, people and who can see what

Pry has no separate "organization" to set up. A **folder** does the job: you put projects in it, add people to it **once**, and they can open everything inside, including projects you add later. Folders can sit inside folders. Everything below works the same on your local server, on an organization server and on a free deployment (the site you drag onto Netlify). The terminal versions of every step are in [Commands.md](Commands.md#folders-and-projects).

**Words to know**

| Word | Meaning |
|---|---|
| **Private** | Only the people you list can see it. To everyone else it does not exist (not even its name). |
| **Public** | Anyone can read it, with no account. |
| **Same as folder** | A project in a folder follows the folder: its people, its visibility. This is the default. |
| **read** · **write** · **admin** | read: browse, clone, pull. write: also push and edit in the browser. admin: also change who has access. |

A project can never be *more* open than the folder around it: nothing public can sit inside a private folder, and a private project inside a folder hides from the folder's people until you list them on the project.

### 1. Where everything is: the dock

```
 +----------------------------------------------------------------------------------+
 |  Pry                                   Create your pry     @you   sign out       |
 +----------------------------------------------------------------------------------+

                    ( Projects  Folders  Deleted  Docs | You  Look )      <- the dock, at the bottom
                          |        |         |                |
                          |        |         |                +-- your profile and account
                          |        |         +-- deleted folders and projects: Restore / Erase for good
                          |        +-- folders, people, visibility  <-- this guide starts here
                          +-- every project you can open
```

The small **Public** or **Private** tag beside your name tells you at a glance whether your whole account is public (see step 7).

### 2. Make a folder

```
 Folders
 +--------------------------------------------+
 |  Your folders                  [+ New folder]|   <-- click
 +--------------------------------------------+

 New folder
 +--------------------------------------------+
 | Name             [ team                   ]|
 | Who can see it   (o) Private  Only the people you add.
 |                  ( ) Public   Anyone can read it, even without an account.
 |                       [ Cancel ]  [ Create ]|
 +--------------------------------------------+
```

1. Click **Folders** in the dock.
2. Click **New folder**, type a name, choose **Private** (the safe choice) or **Public**, click **Create**. You land inside the new folder.
3. To make a folder inside it, open it and click **Folder** (small button, top right).

### 3. Put projects in it

```
 Folders > team                                   [+ Folder] [Add existing project] [+ New project]
 +--------------------------------------------------------------------------------------------+
 |  team   (lock) Private                                                                     |
 |  ----------------------------------------------------------------------------------------  |
 |  (code) you/website      Project      Same as its folder                                   |
 |  (code) you/payroll      Project      Same as its folder                                   |
 +--------------------------------------------------------------------------------------------+
```

- **Add existing project**: a list of the projects you manage appears. Tick the ones you want and click **Add**. Their names do not change; they just move in.
- **New project**: makes an empty project inside the folder. A box then shows the two commands to send your first files (`pry connect …`, `pry push …`).
- Everyone in the folder can now open these projects. Hide one in step 5.

### 4. Add people to the folder

First, **the person needs an account on the same site or server** (step 8 shows what they do). Then, inside the folder, scroll to the **People** card:

```
 +--------------------------------------------------------------------------+
 |  (users) People                                                          |
 |  Everyone listed here can open everything in this folder, including      |
 |  projects added later.                                                   |
 |                                                                          |
 |  bob          [read]                                         [ trash ]   |
 |                                                                          |
 |  [ username        ]  [ read v ]  [ + Add ]        <-- type, choose, click|
 |                                                                          |
 |  Folder visibility   [ Private v ]                                       |
 |  [ Delete folder ]                                                       |
 +--------------------------------------------------------------------------+
```

1. Open the folder (**Folders** → click it).
2. In **People**, type their username, pick **read**, **write** or **admin**, click **Add**.
3. To change someone's level, remove them with the bin icon and add them again with the new level.
4. To take access away, click the bin icon next to their name.

Only an admin of the folder sees the **People** card.

### 5. Hide one project from some of the people

Example: Asha (experienced) should see everything; Ben (new) should not see **payroll**.

1. Put Asha and Ben in the folder as in step 4 (Asha **write**, Ben **read**).
2. Open the **payroll** project (**Projects** → click it) and click its **Settings** tab.
3. Under **Visibility** choose **Private**. Now nobody from the folder can see it.
4. Under **Team**, type Asha's username, pick a level, click **Add person**. Add anyone outside the folder you want, too.
5. Click **Save changes** at the bottom of the page.

Ben no longer sees payroll anywhere, not even its name. To let a project follow its folder again, set **Visibility** back to **Same as folder**.

### 6. Share a project with the whole world

A project is public only if **everything above it is public**: the project itself, its folder(s), and your account.

1. Open the project → **Settings** → **Visibility** → **Public** → **Save changes**. (Inside a private folder this is refused with a message saying why. Make the folder public first, or move the project out of the folder.)
2. Share the address: `https://YOUR-SITE/#/p/you/project`. For search engines and link previews use `https://YOUR-SITE/p/you/project`.
3. Visitors who are not signed in can also click **Folders** and see every public folder and project.

### 7. Make your account public (so you can share, and so recruiters can see your profile)

```
 Top bar:  click your name  ->  your profile page
 +--------------------------------------------------------------------------+
 |  Your Name                                                               |
 |  @you   Pune, India                                                      |
 |                                                                          |
 |  Account   [ Private ]   Your account is private, so none of your        |
 |            projects can be public ...                                    |
 |            [ Make account public ]                                       |
 |            [ https://YOUR-SITE/u/you ]  [ Copy link ]   <-- after it is public
 |  [ Edit profile ]                                                        |
 +--------------------------------------------------------------------------+
```

1. Click your handle at the top, or the person icon in the dock.
2. In the **Account** row click **Make account public**.
3. Click **Copy link** and share it. Anyone can then see your profile, your activity numbers and your **public** projects. Projects you did not mark public stay private.
4. **Make account private** hides your profile and every public project of yours again (it asks first).

### 8. What the person you invite does

1. They open your site and click **Create account** (top right), type a username and click **Create account**. They must **copy the access token** shown once: Pry has no passwords, this token is what signs them in (it is not the `pry_…` admin token that only the site owner has; see [Tokens and passwords](Deployment.md#tokens-and-passwords-which-one-goes-where)). (Closed sign-up? Then you create the account for them; on your own organization server run `pry invite <name>`.)
2. They tell you their username. You add them (step 4 or 5).
3. They sign in (**Sign in**, paste the token) and click **Folders**. The folder appears under **Shared with you**. Clicking it shows the projects inside.
4. To work on one from their computer: `pry connect https://YOUR-SITE`, then `pry clone https://YOUR-SITE/r/you/website`. With **read** they can pull; with **write** they can also `pry push`.

### 9. Deleting, getting back, erasing

- **Delete a folder:** open it → **Delete folder** → confirm. On a free deployment the folder and what is inside move to **Deleted** for 30 days. On the local and organization servers the projects inside are **kept** and become private.
- **Get it back:** dock **Deleted** → **Restore**.
- **Erase for good:** dock **Deleted** → **Erase for good** → **Erase forever**. This removes the stored history and cannot be undone.
- Only an owner of the item, or of a folder above it, can move, delete or restore it.

### 10. The same steps in a terminal

| In the web app | In a terminal |
|---|---|
| Folders → New folder | `pry folder new team` |
| Add existing project | `pry repo move you/website team` |
| People → Add | `pry folder add team bob read` |
| People → bin icon | `pry folder rm team bob` |
| Project → Settings → Visibility → Private | `pry repo visibility team/payroll private` |
| Project → Settings → Team → Add person | `pry repo add team/payroll asha write` |
| Profile → Make account public | `pry folder visibility you public` |
| Delete folder / Deleted → Restore | `pry folder delete team` / `pry folder restore <id>` |

---


## How compression works

The goal is to store *every version* of a project in far less than the sum of the versions. Four layers do it:

1. **Content-defined chunking.** Files are cut into chunks of 16 KB to 256 KB using a rolling gear hash, so
   cut points depend on the content, not on byte offsets. Insert or change a few bytes in a big file and only the nearby chunks are new.
2. **Deduplication.** Each chunk is named by its SHA-256. Identical content is stored once, across files, versions and lanes.
3. **Solid zstd compression.** New chunks are appended to a pack file and compressed with [zstd](https://facebook.github.io/zstd/)
   (default level) in **4 MiB blocks of many objects together**, so redundancy *between* files is exploited, not just within one file.
4. **`pry squeeze`.** Recompresses the whole store at zstd's strongest level in 16 MiB blocks. It is lossless, and `pry verify` proves it.
   It is optional and worth running occasionally (`pry squeeze --remote` also squeezes the server's copy).

Over the network, `pry push` first asks the server which objects it lacks and sends only those, zstd-compressed.

**What this means in practice**

- Source code, text and JSON compress well. Already-compressed data (images, video, zip files, many binaries) does not, and pry will not pretend otherwise.
- The biggest win is usually *not saving things you don't need*: put `node_modules/`, build output and caches in `.pryremove`.
- Editing a large file costs about the size of the changed chunks, not the file (measured below).

---

## Measured results

All rows are real measurements, not estimates. Method: copy the corpus fresh, then `pry init` + `pry save` (autopush off) versus `git init` + `git add -A` + `git commit`;
sizes are `du -sb` of the `.pry` / `.git` folder. Three runs each unless noted; ranges show run-to-run variation.
Git sizes are after `git gc --aggressive`, the most compact git can make them.

### Compression by content type

| Corpus | Original | Git (`gc --aggressive`) | Pry, after `save` | Pry, after `squeeze` |
|---|---|---|---|---|
| **A.** `web-src/node_modules` (946 files, mixed JS/TS/Markdown/JSON **plus an 11.7 MB `esbuild.exe`**) | 22,723,313 B | 7,485,237 B (3.0×) | 6.9–7.1 MB (≈3.2–3.3×) | **6,087,612 B (3.7×)** |
| **A′.** same, **without** `esbuild.exe` (1,017 objects; text only) | 11,028,721 B | 2,712,749 B (4.1×) | 1.93–1.95 MB (≈5.7×) | **1,556,449 B (7.1×)** |
| **E.** this project's own source (46 text files, incl. a 1.3 MB minified bundle) | 1,702,459 B | 1,141,681 B (1.5×) | 600,496 B (2.8×) | **528,975 B (3.2×)** |
| **C.** 50 MiB of random bytes (incompressible) | 52,428,800 B | – | 52,489,223 B (+0.12 %) | 52,499,839 B (+0.14 %) |

Read this as: text-like data shrinks about 3–7× depending on the content; random or already-compressed data does **not** shrink and
costs about 0.1 % overhead. A mixed folder lands in between, which is why corpus A (half of it one binary) is 3.7× while A′ is 7.1×.
Ratios are `original ÷ stored`.

### Editing large files

| Test | Result |
|---|---|
| Save a 50 MiB random file, change **one byte** in the middle, save again | history grew by **95,011 bytes** (≈93 KB), not 50 MiB |

### Speed (first save of a fresh copy; Windows 11 laptop, local disk)

| Corpus | `git add` + `git commit` | `pry save` |
|---|---|---|
| A (22.7 MB, 946 files) | 4.8–5.3 s | **0.41–0.49 s** |
| A′ (11.0 MB) | 3.9–4.1 s | **0.29–0.36 s** |

`status` on a clean tree is **not** faster in pry here: git took 0.125–0.155 s and pry 0.20–0.26 s (process start-up included for both).
Treat the save speed-up as specific to this machine and corpus, since file-system speed and antivirus scanning on Windows affect git a lot.

### Reproduce the numbers

```bash
# corpus A: restore the exact dependency set, then copy it somewhere neutral
cd web-src && npm ci && cd ..
cp -r web-src/node_modules /tmp/corpusA && mkdir /tmp/w && cp -r /tmp/corpusA/. /tmp/w && cd /tmp/w

# pry
pry init bench && pry config autopush off && time pry save -m first
du -sb .pry; pry squeeze; du -sb .pry; pry verify

# git (remove the .pry folder first so it isn't counted)
rm -rf .pry && git init -q && git add -A && git commit -qm first && git gc -q --aggressive && du -sb .git
```

Exact byte counts for git depend on the git version; pry's depend on pry's version and run-to-run parallelism before `squeeze`
(the post-`squeeze` figures were identical on all three runs).

---

## Tests and reliability

**Automated:** `go test ./...` ran on 2026-11-05 against this source: **all 25 test functions passed**
(`internal/diff` 3, `internal/hub` 15, `internal/repo` 4, `internal/store` 2, `cmd/pry` 1; `internal/ignore` and `cmd/pry-setup` have no tests).
They cover: the full local workflow, a store round-trip with dedupe and compaction, chunking equivalence, 3-way merge and diff hunks,
cherry-pick / rebase / blame, and the org server (sign-in, project creation, permissions, pinning, trash retention and restore, quitting the local server).
The collaboration features have their own tests: forking (private by default, the fork link can't be forged), fork momentum, a pull request from a fork through review,
squeeze and a straight-line merge, join / squash / straight-line merges and refused conflicts, issue summaries, labels and permissions,
"which lanes contain this moment", compare ahead / behind, the `ETag` on raw files, and profiles and the contribution graph
(timezone, aliases, one count per moment, private projects staying out of other people's graphs).
The editor and conflict features have theirs too: settling a pull request's conflicts (every refusal leaves the lane untouched; hand-written text, take-a-side, delete, join and squash),
saves that would overwrite a newer edit (refused, with the merge worked out; untouched files and identical text pass), and the diff endpoint behind the editor. Lanes have one: the lane list with ahead / behind and who may delete what, a writer deleting a merged lane but not an unmerged one, merging several lanes with delete-after
(a clashing lane stays, a missing one is reported, squash plus delete works, open pull requests close as merged), and an admin's delete.

**Manual end-to-end checks I ran for this document** (pry built from this source; a real `pry serve` on localhost):

| Check | Result |
|---|---|
| Save 946 files, `squeeze`, delete the working tree, restore with `pry revert .`, compare SHA-256 of every file | **946 / 946 identical** |
| `pry verify` after `squeeze` on corpus A and A′ | all 1,175 and 1,017 stored objects match their fingerprints |
| Org flow: `login` → `init` → `save` → `push` → `invite` → `team add … read` → `clone` as the new user → `pull` | worked; a `read`-only user's `push` is rejected: *"you need write access to myapp"* |
| Ten bad-token sign-ins, then more | first ten return 401, then 429 |
| `backup` → `recover` → `clone` from local hub, `join` with a conflict, `shelf`, `cherry`, `rebase`, `undo` | worked as documented in [Commands.md](Commands.md) |
| Pull-based auto-deploy script (see [Deployment.md](Deployment.md)): no-op when nothing is new, deploys exactly once per new moment | worked over 4 runs |
| Command line against a real `pry serve` (isolated `PRY_HOME`): `init`, `save`, `lane new`, `push --all`, `fork`, `pr new`, `pr list`, `pr show`, `pr summary`, `issue new`, `pr merge --how rebase` | worked; output is quoted in [Commands.md](Commands.md) |
| The new web pages (home profile, pull request, its Changes tab with a saved line comment, Forks, issue) rendered in headless Edge at 1360 px wide, light theme, against seeded demo data | rendered correctly; three layout bugs found this way were fixed |
| The editor driven by a script in headless Edge (real clicks and typing) against a `pry server`: open three files, edit them, `E` marks, Ctrl+S on one, Save all with the diff window, a CRLF file saved back as CRLF, reload with unsaved edits, a new file, Revert; then another person's commit landed first and the save was refused, folded in, settled with the buttons and saved | worked; three bugs found this way were fixed |
| The reworked profile (open type, the climb, glow) with a full year of history, and with a brand-new account that has no moments, in light and dark at 1360 px and the rich one at 390 px; the dial's hover readout | worked; the empty one shows "Day one", the preview year, the command and the goals; neither page scrolls sideways |
| The profile page with a deliberately awful profile (a 55-character hyphenated name, an unbroken 60-character word in the about text, a very long location and URL, long tags and setup values), at 1360 px and 390 px, light and dark | nothing spills out of the card at either width; the page no longer scrolls sideways on a phone |
| The lane picker with eight lanes (five shown plus *Show all lanes (8)*), one-click delete of a lane from the picker, then the all-lanes page: three lanes ticked, *Delete after merging*, Merge (two merged and deleted, one clashed and stayed), *Select the merged lanes*, Delete | worked as described; the API confirmed the lanes that were left |
| The dock and Deleted page on a local server and on an organization server signed in as the owner: two projects deleted through the API, Restore, Erase for good with its confirmation, the empty state, a very long project name | worked; local shows Projects, Deleted, Docs; the server adds Organization, whose page no longer has branding colour, tagline or trash |
| Conflict resolver driven the same way: a pull request clashing on a text file and on an edit-versus-delete, Merge off until both settled, then merged | worked: the merged files held the chosen sides and the clean parts of both lanes |

**Not tested here:** the new pages in dark mode (only the profile was looked at) or in browsers other than Edge, and on phone widths beyond one screenshot of the editor at 390 px; the contribution graph and fork ranking on thousands of projects or forks (they walk history on request, results cached for 30 seconds);
drag-and-drop of folders, the batch bar and typing a draft review comment (only the rendered pages and the API behind them were checked), and the editor with thousands of files in one folder (a folder is listed in one request);
building the Docker image and running it (Docker was not running on the test machine; `docker compose config` was only checked for syntax),
Fly.io / Render / Railway deployments, the Windows installer wizard, macOS, and Linux execution of the server binary (it cross-compiles; I could not run it).

---

## Known limits and gotchas

- **Serverless hosts can't run the server** (Vercel, Netlify, Cloudflare Pages): pry needs a persistent disk.
- **Don't put backups inside the project folder.** `pry backup demo.pryball` inside the project means the next `pry save` captures the backup too (this happened in testing, +16 KB). Write it elsewhere or `pry ignore "*.pryball"`.
- **`pry undo` / `pry rebase` change history after it was mirrored or pushed.** The next mirror or push is refused with *"the remote's "main" has moments you don't have"*. Use `pry push --force` (or `pry pull` first if someone else pushed). On a server, `--force` needs `admin` on that project.
- **`pry pull` needs a clean working tree.** It stops with *"you have unsaved changes"* otherwise. Keep servers that auto-pull free of untracked files (see [Deployment.md](Deployment.md)).
- **The author name in moments is just a label** (`pry config name …`); it is not checked against the account that pushed.
  The contribution graph matches moments by name, so if you commit under a different name than your account, list it as an alias in your profile.
- **Pull requests, issues, reviews and profiles are stored on the server only.** They are not part of `pry push`, `pull`, `clone` or `pry backup`; back up the server's data folder to keep them.
- **A pull request merge never writes conflict markers into the project.** If the lane clashes with the base, the merge is refused and lists the files; settle them with **Resolve conflicts here**, or on your machine (`pry pull`, `pry join`, `pry push`).
  A resolved merge is a join or a squash: a straight-line merge replays moments one at a time and can't take one answer per file.
- **The editor keeps unsaved edits in the browser tab** (`sessionStorage`), not on the server: a different browser, a closed private window, or cleared site data loses them. Save to keep them.
- **Only people with `write` access can approve or merge.** Anyone who can read a project can open issues and pull requests and comment.
- **A fork is a full copy** (it shares nothing on disk with the original), starts private, and a pull request from it is only accepted by the project it was forked from (or a fork of that).
- **Squeezing keeps the moments of every pull request** (even from a deleted fork), so a project can stay larger than its lanes alone suggest.
- **An access token is your password.** Pry has no usernames and passwords: whoever holds a person's access token is that person. The `pry_…` **admin token** is a different secret that only the site owner has and that goes only into the host's settings. See [Tokens and passwords](Deployment.md#tokens-and-passwords-which-one-goes-where). Always use `https://` in production.
- `pry server --status` / `--stop` check the configured port; if you started the server with `--port N`, pass `--port N` again.
- Very large single diffs are skipped in the UI ("file too large to diff"); binary files show "binary file differs".

---

## Project layout and building

```
cmd/pry            the CLI (also runs the local server and the org server)
cmd/pry-setup      the Windows installer (wizard window, UAC, PATH, uninstall)
internal/store     chunking + compressed pack store
internal/repo      lanes, moments, shelf, undo, merge, sync, squeeze, backup, pull request / issue storage, server-side merge strategies, settling conflicts
internal/diff      Myers diff, hunks, 3-way merge
internal/hub       the server: auth, orgs, permissions, sync + browse API, forks, pull requests and issues, conflict resolving, stale-save guard for the editor, profiles and activity, embedded web app
internal/ignore    .pryremove matching and the starter file written by `pry init`
web-src            web app source; the built output is committed in internal/hub/web (a small app.js plus separate downloads for the editor and the docs, loaded only when opened)
deployment         Dockerfile, Compose, Fly / Render / Railway configs for your org server
scripts            build.ps1 (builds everything into dist/), make-icons.mjs and make-winres.py (icons)
icons              the logo and the assets generated from it
```

```
go test ./internal/...                      # tests
cd web-src && npm ci && node build.mjs     # rebuild the web app into internal/hub/web
powershell -File scripts\build.ps1         # everything: web app, tests, all binaries, installer
```

Developer aid: `PRY_CPUPROFILE=out.prof pry save …` writes a CPU profile.
