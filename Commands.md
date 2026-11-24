# Pry project commands

Every command, what it does, and what to expect. Outputs marked **Output** were captured from a real run of pry 1.8.0
(paths shortened, colours removed); other examples describe behaviour read from the source and are marked as such.
Overview and background: [README.md](README.md). Running a server: [Deployment.md](Deployment.md).

```
pry help                 list all commands
pry help <command>       one command's usage and aliases
pry version              print the version (also -v, --version)
pry --update             install the latest pry (see Updating pry below)
```

A mistyped command suggests the closest one and exits with code 2:

```
$ pry sav
✖ unknown command "sav". try `pry help`
  did you mean pry save?
```

Exit codes: `0` success, `1` the command failed (message on stderr), `2` unknown command.
Flags and arguments may come in any order: `pry log main.go -n 3` = `pry log -n 3 main.go`.

## Contents

- [Getting started in five minutes](#getting-started-in-five-minutes)
- [Quick reference](#quick-reference)
- [Naming things: revisions](#naming-things-revisions)
- [Start](#start): `init` `clone`
- [Everyday](#everyday): `add` `save` `status` `diff` `log` `show` `blame` `revert` `ignore`
- [Time and lanes](#time-and-lanes): `lane` `hop` `join` `shelf` `mark` `undo` `ops` `cherry` `rebase`
- [Share](#share): `login` `whoami` `link` `push` `pull` `fork` `pr` `issue` `server` `serve` `open`
- [Customize and team](#customize-and-team): `about` `visibility` `team` `invite` `people`
- [Care and feeding](#care-and-feeding): `squeeze` `verify` `stats` `backup` `recover` `config`
- [Updating pry](#updating-pry): `pry --update`
- [Resolving a conflict](#resolving-a-conflict)
- [Settings, files and environment variables](#settings-files-and-environment-variables)
- [Troubleshooting](#troubleshooting)
- [Glossary](#glossary)

---

## Getting started in five minutes

New to the command line? This is the shortest path. (Installing pry is covered in the [README](README.md#install).)

1. **Open a new terminal after installing.** A terminal is the window where you type commands; windows opened before the install don't know about pry yet.
   On Windows press the Windows key, type `terminal` (or `cmd`) and press Enter. Typing `pry` on its own should list the commands.
2. **Go into your project folder.** Type `cd` and the folder's path, for example `cd C:\Users\YourName\Documents\my-first-project`.
   Shortcut: open the folder in File Explorer, click the address bar, type `cmd` and press Enter; the terminal opens already inside that folder.
3. **Start tracking it and make your first save point** (called a moment):
   ```
   pry init
   pry save -m "My first moment"
   ```
   `pry init` also writes a `.pryremove` file listing things not worth saving (such as `node_modules/` or `.env`). You can ignore it at first.
4. **Look at it in the browser:** `pry server` opens `http://localhost:7777` with all your projects, files, history and the editor. Ctrl+C in the terminal stops it.
5. **The daily habit**, which is most of what you need:
   ```
   pry status                       # what have I changed?
   pry save -m "what I just did"    # make a save point
   ```

Everything else in this file is optional. A mistake is rarely permanent: `pry undo` takes back the last save, join, pull, cherry-pick or rebase.

---

## Quick reference

| Command | Aliases | Does |
|---|---|---|
| `init [name] [--org\|--local]` | | start tracking this folder |
| `clone <url\|name> [folder]` | | copy a project here |
| `add <paths...>` | `gather` | choose paths for the next save |
| `save -m "msg" [--amend] [--force]` | `commit` | capture a moment |
| `status` | `st`, `peek` | what changed since the last moment |
| `diff [rev [rev]] [--stat]` | | line-by-line changes |
| `log [-n 20] [--oneline] [path]` | `timeline` | history |
| `show [rev]` | | one moment in full |
| `blame <file> [rev]` | `who`, `annotate` | who last changed each line |
| `revert [-r rev] <paths...>` | `restore-file` | put files back |
| `ignore <pattern...>` | | add to `.pryremove` |
| `include <about\|ignore>` | | write the smart `.pryabout` / `.pryremove` for an existing project |
| `lane [new\|rm\|mv\|remote] [name]` | `branch` | parallel lines of work |
| `hop [-c] [-f] <lane\|mark\|moment\|->` | `switch`, `checkout` | move to a lane or a point in time |
| `join <lane>` / `join --abort` | `merge` | fold a lane into this one |
| `shelf [save\|list\|pop\|apply\|drop] [id]` | `stash` | put unfinished work aside |
| `mark [name [rev]]` / `mark -d name` | `tag` | name a moment forever |
| `undo` | | take back the last save / join / pull / cherry / rebase |
| `ops` | `oplog` | everything pry did here |
| `cherry <rev...>` | `pick`, `cherry-pick` | copy single moments onto this lane |
| `rebase <lane\|rev>` | | replay this lane on top of another |
| `login [url] [token]` | | sign in to a server |
| `whoami` | | who you are and where you sync |
| `link [url]` | `remote` | show or change this project's remote |
| `push [--all] [--force] [lane...]` | `send` | upload to the server or hub |
| `pull [lane] [--force]` | `fetch`, `bring` | download and fold in |
| `fork [new-name]` | | your own copy of this project on the server |
| `pr [list\|new\|show\|comment\|summary\|merge\|close\|reopen]` | `pull-request` | propose a lane, review it, merge it |
| `issue [list\|new\|show\|comment\|summary\|close\|reopen]` | `issues` | track a problem or an idea |
| `server [--port N] [--no-open] [--status] [--stop]` | `home` | local homepage / open org site |
| `serve [--addr :8080] [--data dir] [--mode org\|local]` | | run a deployable server |
| `open` | | open this project in the browser |
| `about [flags]` | | project page: text, look, links |
| `visibility [public\|org\|private]` | `vis` | who can see the project |
| `team [add <user> [role] \| rm <user>]` | `collab` | collaborators on the project |
| `invite <user> [--owner]` | | create a person; prints their token |
| `people` | | everyone in the organization |
| `squeeze [--remote]` | `gc` | recompress history, losslessly |
| `verify` | `fsck` | re-hash everything |
| `stats` | `weigh` | size and compression |
| `backup [file.pryball]` | | whole history in one file |
| `recover <file.pryball> [folder]` | | rebuild from a backup |
| `config [key value]` | | name, email, mode, org-url, port, hub, update-source, autopush |
| `--update` | `update` | replace this pry with the latest build |

---

## Naming things: revisions

Wherever a command takes a `rev` (`diff`, `show`, `blame`, `mark`, `hop`, `cherry`, `rebase`, `revert -r`), you can use:

| Form | Meaning |
|---|---|
| `HEAD` or `@` (or nothing) | where you are now |
| a lane name | the newest moment on that lane (`main`, `login`) |
| a mark name | the moment that mark points to (`v0.1`) |
| a moment id | at least 4 hex characters of its id (`a3f6`); the full 64 characters work too. Ambiguous prefixes are rejected |
| any of the above + `~N` | N moments back along the first parent (`main~2`, `HEAD~`) |

---

## Start

### `pry init [name] [--org|--local]`

Start tracking the current folder. Creates `.pry/`, and writes a starter `.pryremove` if you don't already have one
(it looks for `package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, `pom.xml`, … and always excludes `.env`).
It also writes a `.pryabout` (a `description:` line and a `tech:` list), worked out from `package.json`, the README and the file types. The project page shows it, and anyone with edit access can change it there.
The name defaults to the folder name (cleaned to letters, digits, `.`, `_`, `-`).

- `--local`: sync to your local hub; every save is mirrored there automatically (`autopush` on). This is the default unless you configured org mode.
- `--org`: sync to `<org-url>/r/<name>`. Needs `pry config org-url …` or `pry login` first. `autopush` is off; you `pry push`.
- Refuses to run inside an existing pry project, and in local mode refuses a name that already exists in your hub.

**Output** (local mode):
```
$ pry init demo
✔ pry project ready: demo
  history lives in ...\demo\.pry
  ignore rules in .pryremove  (edit it any time)
  mirror       your local hub (shown by `pry server`), auto-updated on every save

  next:  pry save -m "first moment"   then
         pry server
```
In org mode the `mirror` line is replaced by `remote  http://your-server/r/demo` and the next step is `pry push`.

### `pry clone <name | url | local:name> [folder]`

Copy a project and check out its default lane. A bare name resolves against your current mode (`local:name` or `<org-url>/r/name`).
The folder defaults to the project name and must be empty or absent. Clones from a server need `pry login` first (for private projects).

**Output** (clone from the local hub):
```
$ pry clone demo cloned
✔ cloned demo into cloned on lane main (5.4 KB on disk, 0.0s)
```
Server example (not captured): `pry clone https://pry.example.com/r/myapp`.

---

## Everyday

### `pry add <paths...>`

Optional. Queues paths so the *next* `pry save` includes only them. With no `add`, `pry save` saves everything.
Paths are recorded, not content: whatever the files contain at save time is what gets saved. Paths must be inside the project; `.` means everything.

**Output:**
```
$ pry add main.go
✔ queued main.go for the next save (paths are captured at save time)

$ pry status
◆ demo  lane main  8a2494e6
  next save only includes: main.go
  + NOTES.txt
  ~ main.go
  1 new, 1 changed, 0 removed - `pry save -m "..."`
```

### `pry save -m "message" [--amend] [--force]`

Capture a moment: a snapshot of the whole project. The message can also be given as trailing words (`pry save fix the bug`).
A message is required unless you use `--amend`.

- `--amend`: replace the last moment (new content and/or message) instead of adding one.
- `--force`: save even if files still contain `<<<<<<<` conflict markers (otherwise the save is refused and lists the files).
- If `autopush` is on for the project (the local-mode default), the save is mirrored to your hub, or pushed to the server.
- Saving with nothing changed prints `nothing to save - your project matches the last moment`.

**Output:**
```
$ pry save -m "first moment"
✔ saved 8a2494e6 on lane main
  5 files  +5 new ~0 changed -0 removed 388 B captured
  mirrored to your local hub
```

### `pry status`

What changed since the last moment: `+` new, `~` changed, `-` removed. Also tells you about an unfinished `join`, `cherry` or `rebase`, and about queued `add` paths.

**Output:**
```
$ pry status
◆ demo  lane main  8a2494e6
  + NOTES.txt
  ~ main.go
  1 new, 1 changed, 0 removed - `pry save -m "..."`

$ pry status        # after saving
◆ demo  lane main  8a2494e6
  ✔ clean - nothing to save
```

### `pry diff [rev [rev]] [--stat]`

| You type | Compares |
|---|---|
| `pry diff` | last moment → your files now |
| `pry diff v0.1` | that moment → your files now |
| `pry diff v0.1 main` | moment → moment |

`--stat` prints only a +/- count per file. Binary files show `binary file differs`.

**Output:**
```
$ pry diff
── NOTES.txt (added +1 -0)
@@ -1,0 +1,1 @@
+notes
── main.go (modified +1 -1)
@@ -1,5 +1,5 @@
 package main
 
 func main() {
-	println("hi")
+	println("hello, world")
 }

$ pry diff --stat
 NOTES.txt                                          +1 -0
 main.go                                            +1 -1
```

### `pry log [-n 20] [--oneline] [path]`

History from where you are, newest first. `-n` limits the count (default 20). `--oneline` is one line per moment. Give a path to see only moments that changed it.
Lanes and marks appear in brackets; a joined moment is flagged `⑂ join`.

**Output:**
```
$ pry log
● 8a2494e6 (main)
   first moment
   maintainer · just now

$ pry log --oneline -n 5
b444c786 (main) resolve join
7ceeeda4 main edit
0b7c6a4e (feature) feature edit
9eb4f770 redo greet
8a2494e6 first moment
```

### `pry show [rev]`

One moment in full: id, author, time, message and its changes (default: where you are).

**Output:**
```
$ pry show
● a3f653254633272160c928c9b34e8d195b4ad83ada7efcc880a7d5e89a7c8ea3
maintainer · just now
greet the world

── main.go (modified +1 -1)
@@ -1,5 +1,5 @@
 ...
```

### `pry blame <file> [rev]`

Who last changed each line, and in which moment. Repeated moments are shown as `·`. Also available as the **Blame** button in the web file viewer.

**Output:**
```
$ pry blame main.go
8a2494e6 2026-11-04 maintainer │ 1) package main
  ·      2026-11-04 maintainer │ 2) 
  ·      2026-11-04 maintainer │ 3) func main() {
a3f65325 2026-11-04 maintainer │ 4) 	println("hello, world")
8a2494e6 2026-11-04 maintainer │ 5) }
```

### `pry revert [-r rev] <paths...>`

Put files back as they were in a moment (default: the last one; use `.` for everything). Your current edits are **shelved first** as an automatic safety copy,
so nothing is lost. Prints `nothing to revert` if the files already match.

**Output:**
```
$ pry revert README.md
✔ restored 1 file (your previous edits are on the shelf: `pry shelf list`)
```

### `pry ignore <pattern...>`

Appends patterns to `.pryremove`. Syntax: `*.log`, `build/`, `/root-only`, `**/cache`, `!keep-me.log`.
Files already saved that now match show as removed on your next save.

**Output:**
```
$ pry ignore "*.tmp" dist/
✔ added *.tmp, dist/ to .pryremove (already-saved files matching it will show as removed on your next save)
```

---

## Time and lanes

### `pry lane [list | new <name> | rm <name> | mv <old> <new> | remote]`

`pry lane` alone lists lanes (`▶` marks the current one). `new` creates a lane from where you are and moves you onto it.
On the server, lanes can also be deleted, or merged and deleted many at a time, from the web app: the lane picker in the project header (a trash button, and **Show all lanes** from five lanes up) and its all-lanes page. See the [README](README.md#lanes-delete-in-one-click-merge-and-delete-many-at-once).
`rm` removes a lane (not the one you're on; its moments stay in history, and `pry ops` can find them). `mv` renames.
`remote` lists the lanes on the project's remote.

**Output:**
```
$ pry lane new login
✔ new lane login - you're on it now

$ pry lane
  login                  a3f65325  greet the world · just now
▶ main                   a3f65325  greet the world · just now

$ pry lane remote
  feature                14671764
  main                   a3f65325
  side                   14671764
```

### `pry hop [-c] [-f|--force] <lane|mark|moment|->`

Move to a lane or to any point in time. **Unsaved edits that don't clash come with you**; clashing edits stop the hop,
or with `--force` they are shelved first. `-` goes back to where you were; `-c` creates the lane. Hopping to a mark or a moment leaves you "off any lane" (looking, not building):
run `pry lane new <name>` before making changes you want to keep.

**Output:**
```
$ pry hop main
✔ hopped to lane main a3f65325
  1 unsaved edit came along

$ pry hop v0.1
✔ now looking at moment a3f65325
  you're off any lane. To keep new work, `pry lane new <name>` first.
```

### `pry join <lane>` · `pry join --abort`

Fold another lane into the current one with a line-level 3-way merge. Outcomes: already up to date; fast-forward; a clean merge (new moment); or conflicts.
On conflicts the files contain markers; edit them, then `pry save`. `--abort` cancels and restores your tree.

**Output** (conflict):
```
$ pry join feature
! joined with 1 conflict - fix these, then `pry save`:
   main.go
  look for <<<<<<< ======= >>>>>>> markers; `pry join --abort` cancels

$ cat main.go
  package main

  func main() {
  <<<<<<< main
  	println("from main")
  =======
  	println("from feature")
  >>>>>>> feature
  }
```
(The markers are indented here only so this document doesn't itself trip pry's conflict check; in a real file they start at the first column.)

### `pry shelf [save|list|pop|apply|drop] [id] [-m msg]`

Put unfinished work aside and get a clean tree. `save` (the default) shelves current changes; `list` shows entries; `pop` brings one back and removes it from the shelf
(newest if you give no id); `apply` brings it back and **keeps** it; `drop` deletes an entry. Automatic safety copies made by `revert`, `hop --force` and `undo` appear here too.
If restoring clashes with your files, the markers are written and the entry is kept.

**Output:**
```
$ pry shelf save -m "wip readme"
✔ shelved wip readme [e79847] - tree is clean again; `pry shelf pop` brings it back

$ pry shelf list
  e79847  wip readme  on main · just now
  44b22c  auto: before undo  on main · just now (automatic safety copy)

$ pry shelf pop
✔ shelf restored
```

### `pry mark [name [rev]] · pry mark -d <name>`

Name a moment permanently (releases, milestones). No arguments lists marks. A mark never moves: to reuse a name, delete it with `-d` first.

**Output:**
```
$ pry mark v0.1
✔ marked a3f65325 as v0.1

$ pry mark
  v0.1               a3f65325  greet the world
```

### `pry undo`

Takes back the last **save, amend, join, pull, cherry or rebase**. The undone moment stays stored and visible in `pry ops`; your files are put back and a safety copy goes on the shelf.
Hops are not undone by `undo`. Note: if the undone moment was already mirrored or pushed, the next mirror/push needs `pry push --force`.

**Output:**
```
$ pry undo
↩ undid "greet the world" - back at 8a2494e6
  the undone moment is still stored; `pry ops` shows it
```

### `pry ops`

The last 30 operations in this project, newest first.

**Output:**
```
$ pry ops
  ce8eef  undo   undid: greet the world  just now
  463bb7  hop    hop to main  just now
  af8f17  hop    hop to v0.1  just now
  929d21  save   greet the world  just now
  bb54fd  save   first moment  just now
```

### `pry cherry <rev...>` · `--continue` · `--abort`

Copy one or more moments onto the current lane. On conflicts it stops; fix the markers, then `pry cherry --continue` (or `--abort`). `pry undo` takes it back.

**Output:**
```
$ pry cherry side
✔ picked 1 moment - lane is now at 14671764
  `pry undo` takes it back
```

### `pry rebase <lane|rev>` · `--continue` · `--abort`

Replay this lane's moments on top of another lane, so history becomes a straight line. Same conflict flow as `cherry`. A lane that contains a join moment can't be rebased
(`lanes that contain joins can't be rebased (use pry join)`). Because it rewrites history, a project with a server remote tells you to run `pry push --force`;
a local-mode project with autopush force-mirrors for you.

**Output:**
```
$ pry rebase main
✔ replayed 0 moments - lane is now at 14671764
  `pry undo` takes it back
  mirrored to your local hub
```
(0 here because that lane's only moment was already in `main`.)

---

## Share

Local mode needs none of this: every save is already mirrored to your hub, so you never need `push` there. For a server, first [deploy one](Deployment.md), then `login`.

The everyday loop with a team server:

```
pry pull                       # get the others' latest work first
# ...do your work...
pry save -m "what I did"
pry push                       # share it
```

If `pry push` says the remote has moments you don't have, someone pushed first: `pry pull`, fix any conflicts (see [Resolving a conflict](#resolving-a-conflict)), `pry save`, `pry push`.

### `pry login [url] [token]`

Sign in to an org server and switch pry to org mode. With only a URL it asks you to paste the token. Verifies the token and saves it in `~/.pry/config.json` (file mode `0600`; on Windows it is sealed with Windows' own encryption).
Which token: the server's **owner** signs in with the **admin token** (the `pry_…` secret set as `PRY_ADMIN_TOKEN`); everyone else uses the **access token** the owner gave them with `pry invite <name>`. See [Tokens and passwords](Deployment.md#tokens-and-passwords-which-one-goes-where).
Refuses a local-mode server URL and an invalid token (`that token isn't valid for …`).

**Output:**
```
$ pry login http://localhost:18080 pry_0123…
✔ signed in to Test Org as admin (owner)
  new projects will now sync to http://localhost:18080
```

### `pry whoami`

**Output** (org mode; in local mode it shows `hub` instead of `server`):
```
$ pry whoami
◆ maintainer <>
  mode    org
  server  http://localhost:18080
  account admin (owner)
```

### `pry link [url]`

No argument: prints this project's remote. With a URL (or bare project name): points the project there. Linking to `local:…` turns autopush on, to a server turns it off.

**Output:**
```
$ pry link
http://localhost:18080/r/myapp
```

### `pry push [--all] [--force] [lane...]`

Upload the current lane (or the lanes you name; `--all` = every lane and mark). Creates the project on the server on first push (private by default).
Only objects the server doesn't have are sent. If someone else pushed first it stops and asks you to `pry pull`. `--force` overwrites the server's lane (needed after `rebase` or `undo` of pushed moments).
You need `write` access, and `--force` needs `admin` on the project (the server answers `force-pushing needs admin access`). A project set to archived refuses pushes (`this project is archived (read-only)`).

**Output:**
```
$ pry push
  created project on http://localhost:18080
  sending 5 new objects
✔ main -> c11adf3c
  5 objects, 771 B of content, 0.0s → http://localhost:18080/r/myapp
```
A user with only `read` access gets: `✖ you don't have access: you need write access to myapp`.

### `pry connect [url] [token] [--signup name]`

Connects this computer to a **free deployment** ([Deployment.md](Deployment.md#free-deployment-no-server-to-manage)), or checks that the connection still works. The `[token]` is your **access token** (the one Pry showed you when you created your account), never the `pry_…` admin token you put in the host's settings. See [Tokens and passwords](Deployment.md#tokens-and-passwords-which-one-goes-where).

```
pry connect https://my-pry.vercel.app --signup ann     # first time: makes the account, prints your token ONCE
pry connect https://my-pry.vercel.app <token>          # first time with an account you already have
pry connect                                           # later: is it still there? is my token still good?
pry connect https://new-address.vercel.app <token>     # point at a different deployment
pry connect --off                                      # forget the link (see "Local only, or the link too?" below)
```

The address must be `https://` (plain `http://` is accepted only for `localhost`). The saved token is only ever sent to that one address. A failed attempt changes nothing. `pry connect` with no arguments exits with an error and says what to do when the deployment is unreachable, is no longer a Pry deployment, no longer accepts your token, or is paused or over its free limit. You can also give the token in the `PRY_TOKEN` environment variable instead of typing it.

### `pry push` with a connected deployment: send everything

Once you are connected to a free deployment (`pry connect`), a plain `pry push` sends **everything in your local hub**: every project (all its lanes and marks), its settings, and the folders it sits in, so the deployment ends up organised like your local server. Run it from any folder.

```
pry push                  # everything: all projects, settings and folders, to the link
pry push --here           # only the project you are in, to the link
pry push --local          # only your local hub: the link is NOT touched
pry push --to othername   # only this project, under another name on the deployment
pry push --force          # overwrite lanes that moved on the server (needs admin on the project)
```

On the deployment a project is addressed as `you/app` (your account name, then the project name), whichever folder it is in. Two people can both have an `app`; one person cannot have two. Projects that are new there are created private; their folders are created and the projects moved into them. If someone else pushed to a project first, that project is reported ("pull first") and the others still go up. Inside a project you cloned from the deployment, a plain `pry push` sends just that project. Get a project on another machine with `pry clone https://your-site/r/app`.

### Local only, or the link too? (important)

You have two places your work lives, and **only you decide when the second one is touched**:

| Command | Your computer (project folder + local hub) | The link (your site) |
|---|---|---|
| `pry save -m "..."` | saved, and mirrored to your local hub | **not touched** |
| `pry push` | n/a | **everything** goes up |
| `pry push --here` | n/a | only this project goes up |
| `pry push --local` | pushes to your local hub only | **not touched** |
| `pry pull` | brings in changes from your **local hub** | **not touched** |
| `pry pull --deploy` | brings in changes made on **the link** (the web app: browser edits, merged pull requests) | read only |
| `pry connect --off` | nothing changes | forgotten: no command talks to it until you `pry connect` again |

Nothing ever goes to the link by itself. `pry save` never sends anything to it. If you never run `pry push` (or you disconnect), the link stays as it was, and your work stays on your computer.

**To use Pry without the link for a while:** just `pry save`. That is already local only (your hub is updated automatically). When you are connected, a plain `pry push` goes to the link, so use `pry push --local` if you want to push without it. To stop all use of the link, run `pry connect --off`. Your projects on the site are not deleted. Keep your token: you need it to connect again.

**Changes made on the web do not appear on your computer by themselves.** After you edit in the browser or merge a pull request there, run `pry pull --deploy` inside the project folder. It fetches the new moments from the link into your folder and mirrors them to your local hub. If you also changed the same project on your computer, `pry pull --deploy` joins both (or lists conflicts to fix, then `pry save`), and then `pry push` sends the result back up.

### `pry pull [lane] [--deploy] [--force]`

Fetch the lane (default: the current one) and fold it in. By default it comes from the project's own remote (your local hub). With `--deploy` it comes from your connected link instead. Results: `already up to date`; `caught up` (fast-forward); `remote changes joined` (clean merge); or conflicts to fix then `pry save`.
It stops with `you have unsaved changes: pry save or pry shelf first` on a dirty tree. `--force` allows overwriting local files that differ from the remote copy. `pry undo` reverts a pull.

**Output:**
```
$ pry pull
already up to date

$ pry pull
✔ caught up to f734662f
```

### `pry fork [new-name]`

Makes your own copy of this project on the server: every lane, mark and moment, **private**, with you as its admin. You need `read` access to the original.
The default name is `<project>-<your-name>` (`<project>-fork` on the local server); the server answers `a project named "…" already exists` if it is taken.
A fork remembers its original and shows how far apart they are. Clone it like any project, work on a lane, then propose the lane with `pry pr new --upstream`.
Needs the server: your organization (`pry login`) or the local one (`pry server`).

**Output:**
```
$ pry fork
✔ forked demo as demo-fork
  get it on your machine:  pry clone local:demo-fork
  see it in the browser:   http://localhost:7790/#/p/demo-fork
```

### `pry pr [list | new | show <n> | comment <n> | summary <n> | merge <n> | close <n> | reopen <n>]`

Pull requests, from the terminal. The same ones are in the web app (**Pull requests** tab), where reviewing line by line is easier. Aliases: `pry pull-request`.
The number is the project's own (`#1`, `#2`, shared with issues). Push the lane first: the server only knows what you pushed.

| Subcommand and flags | Does |
|---|---|
| `list [--all]` | open pull requests (`--all` includes merged and closed) |
| `new -t "title" [-b "details"] [--lane name] [--into base-lane] [--upstream]` | propose the current lane (or `--lane`) for merging into `--into` (default: the project's default lane). `--upstream` proposes this **fork's** lane to the project it was forked from |
| `show <n>` | title, summary, description, how many moments, whether it would clash, and the conversation |
| `comment <n> -m "text"` | add a comment |
| `summary <n> "text"` | set the editable summary shown above the conversation |
| `merge <n> [--how join\|squash\|rebase] [-m "message"]` | merge it (needs `write`). `join` keeps the moments and adds a joining moment (or just moves forward), `squash` makes one new moment, `rebase` replays each moment on top for a straight line |
| `close <n>` / `reopen <n>` | change its state. A merged pull request stays merged |

A merge that would clash changes nothing and lists the files (`can't merge yet: these files conflict with main (…)`). Either settle them in the browser (open the pull request, **Resolve conflicts here**; see [Resolving a conflict](#resolving-a-conflict)), or bring the base into your lane on your machine, fix them, `pry push`.
After a merge, `pry pull` brings the result into your copy.

**Output:**
```
$ pry pr new -t "Add b" -b "adds b.txt"
  note: the server sees the lane as you last pushed it (`pry push` first if you have newer moments)
✔ opened pull request #1
  http://localhost:7790/#/p/demo/pull?n=1

$ pry pr list
  #1    open    Add b  feat → main

$ pry pr show 1
● #1  Add b  open
  by you · just now

    adds b.txt

  1 moments ahead, 0 behind main
  ✔ ready to merge

$ pry pr merge 1 --how rebase
✔ merged #1 into main (rebase)
  `pry pull` to bring it into your copy
```

### `pry issue [list | new | show <n> | comment <n> | summary <n> | close <n> | reopen <n>]`

The same as `pry pr` without lanes and merging: `pry issue new -t "Crash on empty plan" -b "steps…"`, `pry issue summary 3 "Root cause found; fix in review."`.
The **summary** is its own block above the conversation, meant for people who won't read every comment. Anyone with `read` access can open an issue and comment;
the author or someone with `write` access can edit the summary and close it. Labels are set in the web app.

**Output:**
```
$ pry issue new -t "Docs are thin" -b "Add examples"
✔ opened issue #2
  http://localhost:7790/#/p/demo/issue?n=2

$ pry issue list
  #2    open    Docs are thin
```

### `pry server [--port 7777] [--no-open] [--status] [--stop]`

Local mode: starts the homepage for all your projects (data in `~/.pry/hub`) at `http://localhost:7777/` and opens your browser (`--no-open` to skip).
If the port is busy it tries the next 20. If a server is already running it just opens it. Press Ctrl+C to stop, or run `pry server --stop` from another terminal.
`--status` / `--stop` check the configured port, so repeat `--port N` if you used one. In org mode this just opens your org URL.

**Output:**
```
$ pry server --no-open --port 17777

  ◆ pry  local home

  projects  http://localhost:17777/
  data      ...\.pry\hub

  press Ctrl+C to stop

$ pry server --port 17777 --status
✔ running at http://localhost:17777/
$ pry server --port 17777 --stop
✔ stopped the local server
```

### `pry serve [--addr :8080] [--data dir] [--mode org|local]`

Run the deployable server (what the Docker image runs). Each setting comes from the flag, else an environment variable, else a default:

| Flag | Env var | Default |
|---|---|---|
| `--mode` | `PRY_MODE` | `org` |
| `--data` | `PRY_DATA` | `~/.pry/server` |
| `--addr` | `PRY_ADDR`, else `:$PORT` | `:8080` |

In org mode it also reads `PRY_ADMIN_USER` (default `admin`), `PRY_ADMIN_TOKEN` (16+ chars, re-applied every start) and `PRY_ORG_NAME`. Stop it with Ctrl+C.

**Output:**
```
pry 2.2.0 server (org mode) on :18080, data in /data
```

### `pry open`

Prints the project's web address and opens it in your browser (`/#/p/<name>` on your server, or on `http://localhost:<port>` in local mode, with a hint if `pry server` isn't running).

---

## Folders and projects

A folder holds projects and other folders (nested up to 8 deep). Add a person to a folder once and they get access to everything inside. Folders work on all three kinds of server: your **local server** (`pry server`, where they simply group your projects), an **organization server**, and a **free deployment** (`pry connect`). The commands talk to the free deployment if you are connected to one, else your organization server, else the local server (which must be running). In the web app they are under **Folders** in the dock. `pry folder` and `pry repo` take the same subcommands; `new` is the only difference (a folder or a project).

| Command | What it does |
|---|---|
| `pry folder new <path> [--public]` | Make a folder. `team` is top level; `team/inner` is inside `team`. Private unless `--public`. |
| `pry folder list` | Your folders and projects. |
| `pry folder show <path>` | Visibility, your access, people (admins only), what is inside. |
| `pry folder add <path> <user> [read\|write\|admin]` | Give someone access to the folder and everything in it. Default `read`. |
| `pry folder rm <path> <user>` | Take access away. |
| `pry folder visibility <path> public\|private` | Public: anyone can read, no account needed. |
| `pry folder move <path> <new-parent>` | Move it. Only the owner. A public item cannot go inside a private folder. |
| `pry folder delete <path>` | Delete the folder. On a free deployment it goes to the trash (30 days) with what is inside. On the local and organization servers the projects inside are **kept**: they leave the folder and become private. |
| `pry folder trash` · `pry folder restore <id>` | See and bring back deleted things. |
| `pry repo visibility <path> public\|private\|inherit` | `inherit` = use the folder's visibility and people. `private` hides the project from the folder's people until you list them. |
| `pry repo add <path> <user> [role]` · `pry repo rm <path> <user>` | Give or take access to one project, for people inside the folder or outside it. |

Levels: `read` can clone and pull; `write` can also push; `admin` can also change who has access. Things you may not see look exactly like things that do not exist.

On a free deployment a project is addressed as `you/name`, whichever folder it is in. In `pry repo ...` commands a bare `website` means `you/website`, and a folder path is written in front: `team/website` is *your* `website`, placed in `team`.

### Adding people, start to finish

The person needs an account on the same site first (`pry connect https://YOUR-SITE --signup bob`, or **Create account** in the web app; on your own organization server, `pry invite bob`). Then:

```
$ pry folder new team
✔ created folder team (private)
$ pry repo new team/website
✔ created repo team/website (inherit)
$ pry repo new team/payroll
✔ created repo team/payroll (inherit)
$ pry folder add team bob read
✔ bob can now read team
$ pry folder show team
◆ team  folder, private, your access: admin
  bob                  read
  ann/payroll                      repo, inherit, admin
  ann/website                      repo, inherit, admin
```

Hide one project from the folder's people, then let in only who you choose (inside the folder or not):

```
$ pry repo visibility team/payroll private
✔ team/payroll is now private
$ pry repo add team/payroll asha write
✔ asha can now write team/payroll
$ pry repo rm team/payroll asha
✔ asha removed from team/payroll
```

Take someone out, delete, and bring back:

```
$ pry folder rm team bob
✔ bob removed from team
$ pry folder delete team
✔ team moved to the trash (`pry folder trash` lists it; `pry folder restore <id>` brings it back)
$ pry folder trash
  team                             folder, cc92fc9900339aa49a3002fbd5ec84ff
$ pry folder restore cc92fc9900339aa49a3002fbd5ec84ff
```

What the person you added sees and does:

```
$ pry connect https://YOUR-SITE --signup bob       # their account (they may already have one)
$ pry folder list
  team                             folder, private, read
$ pry clone https://YOUR-SITE/r/ann/website
```

### Your whole account: public or private

Your account is a folder named after you that holds all your projects. A project can only be public if **your account is public too** (and every folder above the project).

```
$ pry folder visibility ann public      # share public projects, and let anyone see your profile page
✔ ann is now public
$ pry folder visibility ann private     # hide your profile and every public project of yours again
✔ ann is now private
```

The same switch is in the web app: click your name, then **Make account public**. Public projects stay out of sight unless you also mark each one public (`pry repo visibility <name> public`), and projects you did not mark public stay private.

### Public things, without an account

Anyone can open `https://YOUR-SITE/#/f` (dock **Folders**) and see every public folder and public project, and `https://YOUR-SITE/u/ann` for a public account's profile. Nothing private or merely hidden is ever listed. The step-by-step walk through the screens is in the [README](README.md#teams-folders-people-and-who-can-see-what).

## Customize and team

These talk to the project's remote (the hub or your server) and create the project there if needed.

### `pry about [flags]`

No flags: shows the project page settings. With flags: changes them. The same settings are on the project's **Settings** page in the web app, with a live preview.

| Flag | What it changes |
|---|---|
| `--description "<text>"` | the one-liner under the project name |
| `--website <address>` | a link shown on the page |
| `--topics a,b,c` | small tags |
| `--icon <pry\|path>` | the project's icon: `pry` (the normal Pry icon, default) or the path of an image saved in the project, for example `assets/logo.png` (png, jpg, gif, webp, svg, ico) |
| `--banner "<text>"` | a highlighted announcement across the top |
| `--pin file1,file2` | quick links to important files |
| `--readme <file>` | the primary Markdown file, shown first (default: `README.md`) |
| `--docs tabs\|primary` | `tabs` (default): every `.md` file in the project appears as a tab under the file list; `primary`: only the primary file |
| `--license <name>` | for example `MIT` |
| `--link "Docs=https://..."` | add a named link (repeat the flag for more; each use replaces the existing list) |
| `--theme auto\|dark\|light` | colour mode for this project |
| `--density comfortable\|compact` | how tight the spacing is |
| `--hide a,b` | hide sections of the page: `files`, `readme` (the Markdown files), `timeline`, `lanes`, `stats` |
| `--css <file>` | your own CSS file to restyle the project page (`--css ""` clears it) |
| `--lane <name>` | the default lane shown |
| `--tab-size <n>` | indent width in the editor |
| `--archive` / `--unarchive` | make the project read-only / editable again |
| `--detect` | rewrite `.pryabout` from this folder (`package.json`, `Cargo.toml`, `pyproject.toml`, the README and the file types). Use it alone; the change is saved with your next `pry save` |

**Output:**
```
$ pry about --description "My demo app" --topics go,cli --link "Docs=https://example.com/docs"
✔ about page updated

$ pry about
◆ myapp  [private]
  about        My demo app
  topics       go, cli
  default lane main
  theme        auto / comfortable
  link         Docs → https://example.com/docs

$ pry about --detect
✔ refreshed .pryabout from this folder
  description: My demo app
  tech: go, cli
  saved with your next `pry save`
```

The project page's **About** pencil also has **Detect from project**, which does the same against the files in the lane you are viewing and then saves `.pryabout` as a moment when you press Save.

### `pry visibility [public|org|private]`

No argument shows the current value. `private`: only people on the team. `org`: everyone invited to the organization can read. `public`: anyone with the link.

**Output:**
```
$ pry visibility org
✔ project is now org
```

### `pry team [add <user> [read|write|admin] | rm <user>]`

No argument lists collaborators. `add` defaults to `write`. `read` = browse and clone; `write` = also push and edit; `admin` = also project settings.

**Output:**
```
$ pry team add deploy read
✔ deploy can now read this project

$ pry team
  admin                admin
  deploy               read
```

### `pry invite <user> [--owner]`

Creates a person in the organization (role `member`, or `owner` with `--owner`) and prints their token **once**. Send it privately; they run `pry login <url> <token>`. Owner-only.

**Output:**
```
$ pry invite bob
✔ bob joined as member
  token (shown once): pry_c0844060…
  they run:  pry login http://localhost:18080 <token>
```

### `pry people`

**Output:**
```
$ pry people
  admin                owner
  bob                  member
```

---

## Care and feeding

### `pry squeeze [--remote]`

Recompress all history at the strongest level, losslessly. `--remote` also squeezes the copy in your hub or on your server.

**Output:**
```
$ pry squeeze --remote
✔ squeezed 1.3 KB → 894 B (0.0s, lossless - run `pry verify` to prove it)
✔ server copy squeezed
```

### `pry verify`

Re-hash every stored object. On damage it lists the bad objects and fails; restore from a backup or `pry pull` a healthy copy.

**Output:**
```
$ pry verify
✔ all 14 stored objects match their fingerprints - nothing is damaged
```

### `pry stats`

**Output:**
```
$ pry stats
◆ demo
  newest moment              388 B in 5 files
  whole history on disk      2.0 KB  (3.0 KB of unique content)
  compression                1.5× smaller
  history                    2 moments · 2 lanes · 1 marks · 14 objects
```
(Tiny projects compress poorly because of fixed overhead; see the README for real ratios.)

### `pry backup [file.pryball]`

Write the whole history (all lanes, shelf and settings) to one file; default name `<project>-<date>.pryball`.
**Write it outside the project folder**, otherwise the next `pry save` will capture the backup file too.

**Output:**
```
$ pry backup ../demo.pryball
✔ ../demo.pryball (16.0 KB - the entire history, all lanes, shelf and settings)
```

### `pry recover <file.pryball> [folder]`

Rebuild a project from a backup and check out its files. The folder defaults to the file name without `.pryball`.

**Output:**
```
$ pry recover demo.pryball restored
✔ project rebuilt in restored
```

### `pry config [key value]`

No arguments prints your settings. Keys: `name`, `email` (labels your moments), `mode` (`local`|`org`), `org-url`, `port` (1-65535), `hub` (folder for the local hub), `update-source` (where `pry --update` looks, below),
and `autopush on|off` (applies to the **current project**; run it inside one).

**Output:**
```
$ pry config
  name      maintainer
  email     
  mode      org
  org-url   http://localhost:18080
  port      7777
  hub       ...\.pry\hub
  token     (saved)

$ pry config autopush on
✔ autopush true
```

---

## Updating pry

Replaces the pry you are running with the newest build, in place. It finds the new file in the **update source**, in this order: the `PRY_UPDATE_SOURCE` environment variable,
`pry config update-source <folder or https address>`. Set it once per computer. `pry-setup.exe` does this for you when it runs from a folder that holds a full build (`pry.exe` and `pry-linux-amd64`), and never replaces a value you set yourself. If you build pry yourself with `scripts\build.ps1`, use its `dist` folder, for example `pry config update-source C:\path\to\pry\dist`. The path is stored in your own pry settings, never inside the program.
The source is a folder (or an `https://` address) holding the files `build.ps1` produces: `pry.exe` for Windows, `pry-linux-amd64`, `pry-linux-arm64`, `pry-darwin-arm64`, `pry-darwin-amd64`.

- If the file is identical to the one you have, it says `already up to date` and changes nothing.
- Before replacing anything it runs the new file (`version`) to prove it works; a file that isn't pry is refused and nothing changes.
- On Windows the old program is kept as `pry.exe.old` next to it (removed by the next update). If pry lives in a protected folder such as `C:Program Files`, run it from an administrator terminal.
- A `pry server` that is already running keeps the old version until restarted: `pry server --stop`, then `pry server`.
- Over the network the address must be `https://` (plain `http://` only for this machine), because the downloaded file is run. There is no signature check beyond that; host the binaries somewhere you trust.

**Output** (a real run, the update source set to a folder holding a newer build):
```
$ pry --update
✔ updated pry 1.2.0 -> 9.9.9 (...pry.exe)
  already-running servers keep the old version until restarted: pry server --stop, then pry server

$ pry --update
✔ already up to date (pry 9.9.9)

$ pry --update          # with no update source anywhere
✖ no update source yet: pry config update-source <folder with the built binaries | https://where-you-host-them>
```

---

## Resolving a conflict


A conflict happens when two versions changed **the same line** differently (a `join`, `pull`, `cherry` or `rebase`, or restoring a shelf entry). Pry can't guess which you want,
so it stops and writes both versions into the file:

```
  <<<<<<< main
  the line from your lane
  =======
  the line from the other lane
  >>>>>>> feature
```
(Indented here so this document passes pry's own check; in your file the markers start at the first column.)

1. Open the file and keep what you want: delete the three marker lines and the version you don't want.
2. Finish: `pry save -m "Fixed conflict"` after a `join` or `pull`; `pry cherry --continue` or `pry rebase --continue` if you were in one of those.
3. Changed your mind? `pry join --abort`, `pry cherry --abort` or `pry rebase --abort` puts everything back; `pry undo` reverts a finished pull.

`pry save` refuses to save while `<<<<<<<` lines remain (`unresolved conflict markers (<<<<<<<) in: <files>`), so they can't be forgotten; `--force` overrides that.

**In the browser** you don't need a terminal for any of this:

- **A pull request that clashes:** open it and press **Resolve conflicts here**. Every conflicting file opens with both versions coloured (green = the base lane, blue = the proposed lane)
  and three buttons above each clash: *Keep main* (the base lane's name), *Keep this lane*, *Keep both*. You can also type your own text, or take a whole file from one side (*Take all of …*; *Start over* undoes your edits).
  A file that was edited on one side and deleted on the other, or a file that isn't text, asks you to pick a side. **Merge turns on only when every file is settled.** Then choose Join or Squash and merge:
  the server checks every answer again and either merges everything in one moment or changes nothing. If anyone moves either lane while you work, the merge is refused and you reload to see the newest clashes.
  (A straight-line merge can't take answers; a resolved merge is a join or a squash.)
- **A file that already contains markers** (for example from `pry join`, then `pry push --force`): the editor shows the same buttons above every clash.
- **Saving over someone else's edit** can't happen by accident: see *Open in editor* in the [README](README.md#open-in-editor-the-project-as-a-workspace). If a file changed on the lane after you opened it, nothing is saved,
  your edit is folded into the newest version, and any clash gets these same buttons.

---

## Settings, files and environment variables

| Where | What |
|---|---|
| `~/.pry/config.json` | your global settings (name, email, mode, org-url, token, port, hub) |
| `~/.pry/hub/` | the local hub: a copy of every local-mode project |
| `<project>/.pry/` | the project's history and settings |
| `<project>/.pryremove` | what pry never saves |
| `PRY_HOME` | use another folder instead of `~/.pry` (handy for testing or several identities) |
| `NO_COLOR` | set to disable coloured output (colour is also off when output is piped) |
| `PRY_CPUPROFILE=out.prof` | developer aid: write a CPU profile of the command |
| `PRY_MODE`, `PRY_DATA`, `PRY_ADDR`, `PORT`, `PRY_ADMIN_USER`, `PRY_ADMIN_TOKEN`, `PRY_ORG_NAME` | server settings for `pry serve` ([Deployment.md](Deployment.md)) |

Because colour is off when piped, scripts can parse output safely, for example `pry log -n 1 --oneline | cut -d' ' -f1` prints the newest moment id.

---

## Troubleshooting

Messages are quoted as pry prints them. Server-side problems (tokens, permissions, certificates) are in the table at the end of [Deployment.md](Deployment.md#troubleshooting).

| You see | What it means and what to do |
|---|---|
| `pry` is "not recognized" | You opened the terminal before installing, or "Add to PATH" wasn't ticked. Close the terminal and open a new one; if it persists, run the installer again with PATH ticked |
| `not inside a pry project (run pry init first)` | You are in the wrong folder. `cd` into the project, or run `pry init` there |
| `nothing to save - your project matches the last moment` | Not an error: nothing changed since the last save |
| `your edits to <files> would be overwritten` | A `hop` would clobber your unsaved work. `pry save` first, or `pry shelf` it aside (and `pry shelf pop` later), or `pry hop -f <lane>` (pry shelves it for you) |
| `unresolved conflict markers (<<<<<<<) in: <files>` | Files still contain conflict markers. Fix them ([Resolving a conflict](#resolving-a-conflict)), or `--force` |
| `you have unsaved changes: pry save or pry shelf first` | `pry pull` needs a clean tree. Save or shelve first |
| `a project named "<name>" already lives in your local hub` | Two folders with the same name. Give one a different name: `pry init my-other-name` |
| `the remote's "main" has moments you don't have: pry pull first (or push --force)` | Someone pushed first (`pry pull`), or you rewrote pushed history with `undo` / `rebase` (`pry push --force`, which needs `admin`) |
| `this needs the pry server: start it with pry server, …` | `pry fork`, `pry pr` and `pry issue` talk to a server. Run `pry server` (local mode) or `pry login <url>` (organization) first |
| `can't merge yet: these files conflict with main (…)` | The lane and the base changed the same lines. Merge refuses rather than writing markers. Press **Resolve conflicts here** on the pull request, or: `pry pull`, `pry join main`, fix the files, `pry save`, `pry push`, then merge again |
| `still to settle: <files>` / `<file> still has a conflict marker` | Resolving in the browser: every conflicting file needs an answer and none may still hold a `<<<<<<<` or `>>>>>>>` line the merge wrote |
| `Someone changed these files on the lane after you opened them` | The editor refused to save over their work and folded your edit into the newest version. Settle any clashes with the buttons, then save again |
| `nothing to propose: "main" already contains every moment of that lane` | The lane has nothing new. Save a moment on it and `pry push` first |
| `whoami` says `not signed in - pry login` | Run `pry login https://your-server <token>`. Lost token: an owner can issue a new one (`pry invite`, or **Organization settings, People** in the web app) |
| The local homepage can't start | The port is busy. `pry server --port 8000`; pry also tries the next 20 ports by itself |
| I saved something I shouldn't have | `pry undo`. If it was a secret, also change the secret; `.env` files are skipped by default |
| I changed or deleted a file by accident | Not saved yet: `pry revert <file>`. Already saved: `pry revert -r <older-moment> <file>` (find it with `pry log <file>`) |
| I want the project as it was last week | `pry log`, find the moment, `pry hop <moment>`. Come back with `pry hop main`. While time-travelling you are not on a lane: run `pry lane new <name>` before making changes you want to keep |
| Is my data safe? | `pry verify` re-checks every stored byte; `pry backup ../name.pryball` keeps a one-file copy. Pry does not delete saved moments when you undo, shelve or revert |

---

## Glossary

Moment, lane, hop, join, shelf and mark are defined in the [README](README.md#how-it-works). The rest:

| Term | Meaning |
|---|---|
| **Project** | a folder pry is tracking (it contains a `.pry` folder) |
| **Hub** | the private copy of all your local-mode projects in `~/.pry/hub`; what `pry server` shows |
| **Server / org** | a computer your team shares that runs `pry serve` |
| **Access token** | the secret that signs a person in (Pry has no passwords): the web **Sign in** page and `pry connect` / `pry login` ask for it. Shown once when the account is made |
| **Admin token** | the `pry_…` secret the person running a site sets in the host's `PRY_ADMIN_TOKEN` setting. Not for signing in to a free site. On your own organization server it is also the owner's sign-in token. See [Deployment.md](Deployment.md#tokens-and-passwords-which-one-goes-where) |
| **Push / pull** | send your moments up to the server / bring others' moments down |
| **Fork** | your own full copy of someone's project on the server, remembering where it came from |
| **Pull request** | a proposal to merge a lane (yours, or one from a fork) into a lane of the project, with a diff, reviews and a conversation |
| **Summary** | the short, editable status above a pull request's or issue's conversation |
| **Review** | one verdict plus all your line comments, sent together as a single entry |
| **Batch** | edits and uploads kept in your browser tab until you commit them together as one moment |
| **Open in editor** | the full-screen, code-editor view of a project: explorer, tabs, many files open at once, save one or save all |
| **E / N mark** | on a file in the editor: **E** = edited since it was last saved, **N** = new, not in the project yet |
| **Alias** | another author name or email you commit under, so your profile's graph counts those moments too |
| **Conflict** | two versions changed the same line; you choose which to keep |
| **Terminal** | the window where you type commands |
| **`.pryremove`** | the list of files pry never saves |
| **Squeeze** | recompress the history as small as possible without losing anything |
