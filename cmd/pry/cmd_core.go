package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"pry/internal/about"
	"pry/internal/ignore"
	"pry/internal/repo"
)

func registerAll() {
	reg(&command{"init", nil, "Start", "init [name] [--org|--local]", "start tracking this folder (auto-writes a smart .pryremove)", cmdInit})
	reg(&command{"clone", nil, "Start", "clone <url|name> [folder]", "copy a project from your server (or the hub) here", cmdClone})
	reg(&command{"add", []string{"gather"}, "Everyday", "add <paths...>", "pick paths for the next save (no add = save everything)", cmdAdd})
	reg(&command{"save", []string{"commit"}, "Everyday", "save -m \"message\" [--amend] [--force]", "capture a moment: a snapshot of your project", cmdSave})
	reg(&command{"status", []string{"st", "peek"}, "Everyday", "status", "what changed since your last moment", cmdStatus})
	reg(&command{"diff", nil, "Everyday", "diff [rev [rev]] [--stat]", "see exactly what changed, line by line", cmdDiff})
	reg(&command{"log", []string{"timeline"}, "Everyday", "log [-n 20] [--oneline] [path]", "your project's timeline", cmdLog})
	reg(&command{"show", nil, "Everyday", "show [rev]", "one moment in full: message + changes", cmdShow})
	reg(&command{"revert", []string{"restore-file"}, "Everyday", "revert [-r rev] <paths...>", "put files back as they were (your edits go to the shelf first)", cmdRevert})
	reg(&command{"ignore", nil, "Everyday", "ignore <pattern...>", "add patterns to .pryremove", cmdIgnore})
	reg(&command{"include", nil, "Everyday", "include <about|ignore>", "add the smart .pryabout or .pryremove to an existing project", cmdInclude})
	reg(&command{"lane", []string{"branch"}, "Time & lanes", "lane [new|rm|mv] [name]", "parallel lines of work", cmdLane})
	reg(&command{"hop", []string{"switch", "checkout"}, "Time & lanes", "hop [-c] [-f] <lane|mark|moment|->", "jump to a lane or any point in time (edits travel with you)", cmdHop})
	reg(&command{"join", []string{"merge"}, "Time & lanes", "join <lane> | join --abort", "fold another lane into this one (3-way, line-level)", cmdJoin})
	reg(&command{"shelf", []string{"stash"}, "Time & lanes", "shelf [save|list|pop|apply|drop] [id]", "put unfinished work aside, safely", cmdShelf})
	reg(&command{"mark", []string{"tag"}, "Time & lanes", "mark [name [rev]] | mark -d name", "name a moment forever (releases, milestones)", cmdMark})
	reg(&command{"undo", nil, "Time & lanes", "undo", "take back the last save / join / pull (nothing is lost)", cmdUndo})
	reg(&command{"ops", []string{"oplog"}, "Time & lanes", "ops", "everything pry has done in this project", cmdOps})
	registerSeq()
	registerRemote()
	registerConnect()
	registerCollab()
	registerTools()
}

func cmdInit(args []string) error {
	fs := newFS("init")
	org := fs.Bool("org", false, "")
	local := fs.Bool("local", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	cwd, _ := os.Getwd()
	if above, err := repo.Find(cwd); err == nil {
		return fmt.Errorf("this folder is already inside the pry project at %s", above.Root)
	}
	name := sanitizeName(filepath.Base(cwd))
	if len(fs.pos) > 0 {
		name = sanitizeName(fs.pos[0])
	}
	mode := glob.Mode
	if *org {
		mode = "org"
	}
	if *local {
		mode = "local"
	}
	if mode == "org" && glob.OrgURL == "" {
		return errors.New("no organization URL is set. Run `pry config org-url https://your-site` and `pry login`, or use `pry init --local`")
	}
	if mode == "local" {
		d := repo.HubRepoDir(glob.Hub, name)
		if hub, err := repo.OpenBare(d); err == nil {
			n := len(hub.Lanes())
			hub.Close()
			if n > 0 {
				return fmt.Errorf("a project named %q already lives in your local hub. Pick another name: pry init <name>  (or pry clone %s)", name, name)
			}
		}
	}
	r, err := repo.Init(cwd, name)
	if err != nil {
		return err
	}
	defer r.Close()
	writeStarter(cwd, ".pryremove", name)
	writeStarter(cwd, ".pryabout", name)
	r.Cfg.Remote = ""
	if mode == "org" || mode == "local" {
		r.Cfg.Remote = remoteURLFor(name)
		r.Cfg.AutoPush = mode == "local"
	}
	if err := r.SaveConfig(); err != nil {
		return err
	}
	if mode == "local" {
		if b, err := repo.OpenRemote(r.Cfg.Remote, "", glob.Hub); err == nil {
			if hr, ok := b.(*repo.Repo); ok {
				hr.Close()
			}
		}
	}
	fmt.Printf("%s %s\n", green("✔"), bold("pry project ready: "+name))
	fmt.Printf("  %s %s\n", dim("history lives in"), filepath.Join(cwd, ".pry"))
	fmt.Printf("  %s %s\n", dim("ignore rules in"), ".pryremove  (edit it any time)")
	fmt.Printf("  %s %s\n", dim("about        "), ".pryabout  (description and tech tags shown on the project page)")
	if mode == "local" {
		fmt.Printf("  %s %s\n", dim("mirror      "), "your local hub (shown by `pry server`), auto-updated on every save")
	} else {
		fmt.Printf("  %s %s\n", dim("remote      "), r.Cfg.Remote)
	}
	fmt.Printf("\n  next:  %s   %s\n", bold("pry save -m \"first moment\""), dim("then"))
	if mode == "org" {
		fmt.Printf("         %s\n", bold("pry push"))
	} else {
		fmt.Printf("         %s\n", bold("pry server"))
	}
	return nil
}

// writeStarter creates .pryremove or .pryabout from what the folder looks like, unless it already exists. It reports whether it wrote the file.
func writeStarter(root, file, name string) bool {
	p := filepath.Join(root, file)
	if _, err := os.Stat(p); err == nil {
		return false
	}
	has := func(n string) bool { _, err := os.Stat(filepath.Join(root, n)); return err == nil }
	text := ignore.Defaults(has)
	if file == ".pryabout" {
		text = about.Generate(root, name)
	}
	return os.WriteFile(p, []byte(text), 0o644) == nil
}

func cmdInclude(args []string) error {
	files := map[string]string{"about": ".pryabout", "ignore": ".pryremove"}
	if len(args) != 1 || files[args[0]] == "" {
		return errors.New("include what? `pry include about` (writes .pryabout) or `pry include ignore` (writes .pryremove)")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	f := files[args[0]]
	if !writeStarter(r.Root, f, r.Cfg.Name) {
		return fmt.Errorf("%s already exists (or could not be written); edit it directly", f)
	}
	fmt.Printf("%s wrote %s %s\n", green("✔"), f, dim("(worked out from this folder; edit it any time, and it is saved with your next `pry save`)"))
	return nil
}

func cmdAdd(args []string) error {
	fs := newFS("add")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) == 0 {
		return errors.New("which paths? e.g. `pry add src/ README.md` (or just `pry save` to save everything)")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	rel, err := relPaths(r, fs.pos)
	if err != nil {
		return err
	}
	for i, p := range rel {
		if p == "." {
			rel[i] = "."
			continue
		}
		if _, err := os.Stat(r.Root + "/" + p); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err := r.Stage(rel); err != nil {
		return err
	}
	fmt.Printf("%s queued %s for the next save %s\n", green("✔"), strings.Join(rel, ", "), dim("(paths are captured at save time)"))
	return nil
}

func changeSummary(cs []repo.Change) (a, m, d int) {
	for _, c := range cs {
		switch c.Kind {
		case 'A':
			a++
		case 'M':
			m++
		case 'D':
			d++
		}
	}
	return
}

func cmdSave(args []string) error {
	fs := newFS("save")
	msg := fs.String("m", "", "")
	fs.StringVar(msg, "message", "", "")
	amend := fs.Bool("amend", false, "")
	force := fs.Bool("force", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if *msg == "" && len(fs.pos) > 0 {
		*msg = strings.Join(fs.pos, " ")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	res, err := r.Save(repo.SaveOpts{Msg: *msg, Amend: *amend, Force: *force})
	if err != nil {
		return err
	}
	if res.Empty {
		fmt.Println(dim("nothing to save - your project matches the last moment"))
		return nil
	}
	a, m, d := changeSummary(res.Changes)
	fmt.Printf("%s saved %s on lane %s\n", green("✔"), bold(res.ID.Short()), accent(laneName(res.Lane)))
	fmt.Printf("  %s  %s %s %s %s\n", dim(plural(res.Files, "file", "files")), green(fmt.Sprintf("+%d new", a)), yellow(fmt.Sprintf("~%d changed", m)), red(fmt.Sprintf("-%d removed", d)), dim(human(res.Raw)+" captured"))
	autoPush(r)
	return nil
}

func laneName(l string) string {
	if l == "" {
		return "(detached)"
	}
	return l
}

func autoPush(r *repo.Repo) {
	if !r.Cfg.AutoPush || r.Cfg.Remote == "" {
		return
	}
	b, err := remoteFor(r, true)
	if err == nil {
		_, err = r.Push(b, repo.PushOpts{})
		if c, ok := b.(*repo.Repo); ok {
			c.Close()
		}
	}
	if err != nil {
		fmt.Println(yellow("  ! couldn't mirror to your hub: ") + err.Error())
	} else {
		fmt.Println(dim("  mirrored to your local hub"))
	}
}

func cmdStatus(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	st, err := r.Status()
	if err != nil {
		return err
	}
	head := "no moments yet"
	if st.HasHead {
		head = st.Head.Short()
	}
	fmt.Printf("%s %s  lane %s  %s\n", accent("◆"), bold(r.Cfg.Name), accent(laneName(st.Lane)), dim(head))
	if st.Seq != "" {
		name := map[string]string{"pick": "cherry", "rebase": "rebase"}[st.Seq]
		fmt.Println(yellow("  a " + st.Seq + " is in progress: fix files with <<<<<<< markers, then `pry " + name + " --continue` (or `pry " + name + " --abort`)"))
	}
	if st.Merging {
		fmt.Println(yellow("  a join is in progress: fix files with <<<<<<< markers, then `pry save` (or `pry join --abort`)"))
	}
	if len(st.Staged) > 0 {
		fmt.Printf("  %s %s\n", dim("next save only includes:"), strings.Join(st.Staged, ", "))
	}
	if len(st.Changes) == 0 {
		fmt.Println(green("  ✔ clean") + dim(" - nothing to save"))
		return nil
	}
	for _, c := range st.Changes {
		switch c.Kind {
		case 'A':
			fmt.Printf("  %s %s\n", green("+"), c.Path)
		case 'M':
			fmt.Printf("  %s %s\n", yellow("~"), c.Path)
		case 'D':
			fmt.Printf("  %s %s\n", red("-"), c.Path)
		}
	}
	a, m, d := changeSummary(st.Changes)
	fmt.Printf("  %s\n", dim(fmt.Sprintf("%d new, %d changed, %d removed - `pry save -m \"...\"`", a, m, d)))
	return nil
}

func printDiffs(fds []repo.FileDiff) {
	for _, f := range fds {
		fmt.Printf("%s %s %s\n", bold("──"), bold(f.Path), dim(fmt.Sprintf("(%s +%d -%d)", f.Kind, f.Add, f.Del)))
		switch {
		case f.Binary:
			fmt.Println(dim("   binary file differs"))
		case f.TooBig:
			fmt.Println(dim("   file too large to diff"))
		}
		for _, h := range f.Hunks {
			fmt.Println(cyan(fmt.Sprintf("@@ -%d,%d +%d,%d @@", h.OldStart, h.OldLines, h.NewStart, h.NewLines)))
			for _, l := range h.Lines {
				switch l.T {
				case '+':
					fmt.Println(green("+" + l.S))
				case '-':
					fmt.Println(red("-" + l.S))
				default:
					fmt.Println(" " + l.S)
				}
			}
		}
	}
}

func cmdDiff(args []string) error {
	fs := newFS("diff")
	stat := fs.Bool("stat", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	var old, new map[string]repo.Entry
	switch len(fs.pos) {
	case 0, 1:
		if len(fs.pos) == 0 {
			old, err = r.HeadFlat()
		} else {
			var h repo.Hash
			if h, err = r.Resolve(fs.pos[0]); err == nil {
				old, err = r.CommitFlat(h)
			}
		}
		if err != nil {
			return err
		}
		if new, err = r.Snapshot(); err != nil {
			return err
		}
	case 2:
		for i, dst := range []*map[string]repo.Entry{&old, &new} {
			h, e := r.Resolve(fs.pos[i])
			if e != nil {
				return e
			}
			if *dst, e = r.CommitFlat(h); e != nil {
				return e
			}
		}
	default:
		return flag.ErrHelp
	}
	fds, err := r.DiffFlats(old, new, 3)
	if err != nil {
		return err
	}
	if len(fds) == 0 {
		fmt.Println(dim("no differences"))
		return nil
	}
	if *stat {
		for _, f := range fds {
			fmt.Printf(" %-50s %s %s\n", f.Path, green(fmt.Sprintf("+%d", f.Add)), red(fmt.Sprintf("-%d", f.Del)))
		}
		return nil
	}
	printDiffs(fds)
	return nil
}

func cmdLog(args []string) error {
	fs := newFS("log")
	n := fs.Int("n", 20, "")
	one := fs.Bool("oneline", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	_, head, ok := r.Head()
	if !ok {
		fmt.Println(dim("no moments yet - `pry save -m \"first\"`"))
		return nil
	}
	deco := map[repo.Hash][]string{}
	for l, h := range r.Lanes() {
		deco[h] = append(deco[h], l)
	}
	for m, h := range r.Marks() {
		deco[h] = append(deco[h], "mark:"+m)
	}
	var path string
	if len(fs.pos) > 0 {
		rel, err := relPaths(r, fs.pos[:1])
		if err != nil {
			return err
		}
		path = rel[0]
	}
	hist, err := r.History(head, 0)
	if err != nil {
		return err
	}
	shown := 0
	for _, h := range hist {
		c, err := r.GetCommit(h)
		if err != nil {
			continue
		}
		if path != "" && len(c.Parents) > 0 {
			if pc, err := r.GetCommit(c.Parents[0]); err == nil && r.SamePath(c.Tree, pc.Tree, path) {
				continue
			}
		}
		tag := ""
		if d := deco[h]; len(d) > 0 {
			tag = " " + accent("("+strings.Join(d, ", ")+")")
		}
		if *one {
			fmt.Printf("%s%s %s\n", yellow(h.Short()), tag, firstLine(c.Msg))
		} else {
			merge := ""
			if len(c.Parents) > 1 {
				merge = dim(" ⑂ join")
			}
			fmt.Printf("%s %s%s%s\n   %s\n   %s\n\n", accent("●"), yellow(h.Short()), tag, merge, c.Msg, dim(c.Author+" · "+ago(c.Time)))
		}
		if shown++; shown >= *n {
			break
		}
	}
	return nil
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

func cmdShow(args []string) error {
	fs := newFS("show")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	spec := "HEAD"
	if len(fs.pos) > 0 {
		spec = fs.pos[0]
	}
	h, err := r.Resolve(spec)
	if err != nil {
		return err
	}
	c, err := r.GetCommit(h)
	if err != nil {
		return err
	}
	fmt.Printf("%s %s\n%s\n%s\n\n", accent("●"), yellow(h.String()), dim(c.Author+" · "+ago(c.Time)), c.Msg)
	nf, err := r.Flatten(c.Tree)
	if err != nil {
		return err
	}
	of := map[string]repo.Entry{}
	if len(c.Parents) > 0 {
		if of, err = r.CommitFlat(c.Parents[0]); err != nil {
			return err
		}
	}
	fds, err := r.DiffFlats(of, nf, 3)
	if err != nil {
		return err
	}
	printDiffs(fds)
	return nil
}

func cmdRevert(args []string) error {
	fs := newFS("revert")
	rev := fs.String("r", "", "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) == 0 {
		return errors.New("which files? e.g. `pry revert src/app.js` (use `.` for everything)")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	rel, err := relPaths(r, fs.pos)
	if err != nil {
		return err
	}
	n, err := r.Revert(rel, *rev)
	if err != nil {
		return err
	}
	if n == 0 {
		fmt.Println(dim("nothing to revert"))
		return nil
	}
	fmt.Printf("%s restored %s %s\n", green("✔"), plural(n, "file", "files"), dim("(your previous edits are on the shelf: `pry shelf list`)"))
	return nil
}

func cmdIgnore(args []string) error {
	if len(args) == 0 {
		return errors.New("which patterns? e.g. `pry ignore dist/ *.log`")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	p := filepath.Join(r.Root, ".pryremove")
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	for _, a := range args {
		fmt.Fprintln(f, a)
	}
	fmt.Printf("%s added %s to .pryremove %s\n", green("✔"), strings.Join(args, ", "), dim("(already-saved files matching it will show as removed on your next save)"))
	return nil
}
